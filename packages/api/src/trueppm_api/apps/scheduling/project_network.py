"""One project's scheduler network, held by its accepted cross-project predecessors.

Once a program holds an accepted cross-project link, the stored dates of every member
come from one merged pass (``projects.program_schedule.gather_program_schedule``). The
readers that rebuild a single project on demand (the Monte Carlo run and what-if, the
schedule what-if, the derivation and the driving chain) cannot see the other project,
so on their own they answer for a network the stored schedule does not describe: a task
that waits eight weeks on another project starts on day one.

:func:`build_project_network` is the one builder those readers share. It adds the
other projects back as **dates**: each open task with an accepted external predecessor
is held at the start or the finish that link imposes, read from the predecessor's stored
dates. A hold is a bound and never a pin: work can still move later, and earlier down to
the hold.

What this does not do is model the other project's uncertainty. Its dates are taken as
fixed, so a forecast here is conditional on them; :attr:`ProjectNetwork.external_inputs`
is the fact every response carries to say so. A program-scoped simulation is the full
answer.

The imposed dates are the engine's own, not arithmetic done here: the external links and
nothing else are scheduled as a small network (:meth:`ExternalLinks.impose`). Reading
the held task's *stored* start instead would be simpler and wrong for a what-if, because
that start may be set by a task in this project, and pulling that task in would then
appear to change nothing.

How each bound enters this project's network:

- A finish-to-start or start-to-start link bounds the start of work. It becomes a
  start-no-earlier-than floor on the held task.
- A finish-to-finish or start-to-finish link bounds the finish. A start floor cannot say
  that (it moves with the duration, and a start-to-finish link also lifts the project
  start off the task, which no floor can do), so the held task gets a real link of that
  type from an **anchor**: a one-day task fixed on the date.
- A milestone is an instant, and which edge of a day it sits on decides what follows it
  (#4079). One at the end of a day is linked from an anchor on that day.
- A project that starts later than its program takes its own start as a constraint in
  the program pass, not as the plan's start. Work reads the two alike. A milestone does
  not: on the plan's start it hands on the earlier instant its predecessor gave it, on a
  constraint it does not, so its hold is read with that constraint on it.

Anchors are engine input only. Nothing that reports tasks may show one:
:meth:`ProjectNetwork.own_ids` and :meth:`ProjectNetwork.own_result` leave them out.

One known limit: a what-if that pulls in *all* the remaining work of a task held by a
finish-to-start link shows it at the start of the next working day, not at the end of the
predecessor's last one. The two are the same working-time instant.
"""

from __future__ import annotations

import dataclasses
from collections.abc import Collection, Iterable
from datetime import date, timedelta
from typing import Any
from uuid import NAMESPACE_OID, uuid5

from trueppm_api.apps.projects.models import Dependency, EstimationMode, Project, Task

from .services import (
    ENGINE_TASK_ORDER,
    SchedGraph,
    build_children_map,
    build_sched_graph,
    build_sched_tasks,
    resolve_cpm_status_date,
)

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
    # Ordered because list order is part of the engine document, and so of
    # ``input_hash`` (#5329). The Monte Carlo seed sorts dependencies itself.
    db_deps = (
        Dependency.live.filter(predecessor__project_id=project_pk)
        .only("id", "predecessor_id", "successor_id", "dep_type", "lag")
        .order_by("id")
    )
    return [
        to_sched_dependency(d)
        for d in db_deps
        if str(d.predecessor_id) in included_ids and str(d.successor_id) in included_ids
    ]


def _program_members(program_id: Any) -> Any:
    """The member projects the program pass merges."""
    from trueppm_api.apps.projects.lifecycle import visible_projects

    return visible_projects(Project.objects.filter(program_id=program_id, is_deleted=False))


def accepted_external_links(project: Project) -> list[Dependency]:
    """The live, accepted links into ``project`` that the program pass would schedule.

    The same membership rule as ``gather_program_schedule``: both ends in one program,
    neither project deleted nor a draft, and never a link still pending acceptance. A
    draft successor schedules itself (``_escalate_to_program``), so it has none.
    """
    if project.program_id is None:
        return []
    members = _program_members(project.program_id)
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


def _day_before(day: date) -> date:
    return date.fromordinal(day.toordinal() - 1)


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


#: Calendar key of the seven-day calendar the milestone feeder and the anchors run on, so
#: one fixed on a non-working day keeps that day.
_EVERY_DAY = "every-day"

# engine-boundary-ok: the length of a one-day task and a one-day lag, not a date offset.
_ONE_DAY = timedelta(days=1)


def _closed_milestone_instants(
    closed: list[Any], sf_linked: Collection[str], calendars: dict[str, Any], program_start: date
) -> dict[str, tuple[date, bool]]:
    """Where the links out of each closed milestone measure from: ``(midnight, at day end)``.

    The stored midnight does not say. On a closed milestone it is the hand-back, returned
    unchanged (#5089), and the engine clamps it to the recorded day where it reads it, by a
    rule that turns on the program's start. So the engine is asked, from that start: a
    milestone with no lag behind each one takes over its instant and its edge. The probe
    also has a start-to-finish link in, from long before, because without one the program's
    start would hold it.
    """
    from trueppm_scheduler.engine import schedule
    from trueppm_scheduler.models import Dependency as SchedDependency
    from trueppm_scheduler.models import DependencyType
    from trueppm_scheduler.models import Project as SchedProject
    from trueppm_scheduler.models import Task as SchedTask

    if not closed:
        return {}
    days = [
        d
        for t in closed
        for d in (t.actual_start, t.actual_finish, t.planned_start, t.live_link_on)
        if d is not None
    ]
    long_before = date.fromordinal(min([program_start, *days]).toordinal() - 30)
    early = SchedTask(
        id="long-before",
        name="",
        duration=_ONE_DAY,
        calendar_id=_EVERY_DAY,
        percent_complete=100.0,
        actual_start=long_before,
        actual_finish=long_before,
    )
    probes = {
        t.id: SchedTask(
            id=f"after:{t.id}", name="", duration=timedelta(), calendar_id=t.calendar_id
        )
        for t in closed
    }
    result = schedule(
        SchedProject(
            id="closed-milestones",
            name="",
            start_date=program_start,
            tasks=[early, *closed, *probes.values()],
            dependencies=[
                *(SchedDependency(predecessor_id=t, successor_id=p.id) for t, p in probes.items()),
                *(
                    SchedDependency(
                        predecessor_id=early.id, successor_id=t, dep_type=DependencyType.SF
                    )
                    for t in (*(p.id for p in probes.values()), *(probes.keys() & set(sf_linked)))
                ),
            ],
            calendar=calendars[_EVERY_DAY],
            calendars=calendars,
        )
    )
    placed: dict[str, Any] = {t.id: t for t in result.tasks}
    return {
        t: (placed[p.id].milestone_link_on, placed[p.id].milestone_at_day_end)
        for t, p in probes.items()
    }


def _stand_ins(
    row: Task, sched: Any, calendar_id: str, closed_at: tuple[date, bool] | None
) -> tuple[list[Any], list[Any]]:
    """An external predecessor pinned at its stored dates: ``(tasks, links between them)``.

    Unfinished work is started at its stored early start, from where the engine lays the
    same remaining duration to the same stored finish. Finished work keeps its actuals.

    A milestone is one instant, and its links measure from a midnight and an edge of the
    day, whatever day it is shown on: which edge decides whether a successor starts that
    day or the next (#4079). Those are the stored ones, or ``closed_at`` for a finished one
    (:func:`_closed_milestone_instants`). A one-day feeder puts the milestone back there,
    finishing at that midnight for the end of a day and starting at it for the start of
    one. A finished milestone is reopened for it. Left signed off, it would be read against
    the start of this pass, which is earlier than the program's so that no lead is cut
    short.
    """
    from trueppm_scheduler.models import Dependency as SchedDependency
    from trueppm_scheduler.models import DependencyType
    from trueppm_scheduler.models import Task as SchedTask

    start: Any = row.early_start  # set: a predecessor with no dates has no stand-in
    if sched.duration:
        # A finish with no recorded date is pinned by its start; one with a date is not.
        pin = None if _is_complete(sched) and sched.actual_finish is not None else start
        return [dataclasses.replace(sched, calendar_id=calendar_id, planned_start=pin)], []
    if closed_at is not None:
        midnight, at_day_end = closed_at
    else:
        at_day_end = row.milestone_at_day_end or row.milestone_link_at_day_end
        # Older recalculations did not store the midnight; it is the shown day's own then.
        midnight = row.milestone_link_on or (
            date.fromordinal(start.toordinal() + 1) if at_day_end else start
        )
    feeder = SchedTask(
        id=f"{sched.id}:edge",
        name="",
        duration=_ONE_DAY,
        calendar_id=_EVERY_DAY,
        planned_start=_day_before(midnight) if at_day_end else midnight,
    )
    milestone = dataclasses.replace(
        sched,
        calendar_id=calendar_id,
        planned_start=None,
        percent_complete=0.0,
        actual_start=None,
        actual_finish=None,
        live_day_end_on=None,
        live_link_on=None,
    )
    return [milestone, feeder], [
        SchedDependency(
            predecessor_id=feeder.id,
            successor_id=sched.id,
            dep_type=DependencyType.FS if at_day_end else DependencyType.SS,
        )
    ]


def _pin_at_stored_dates(
    predecessors: list[Any],
    rows: dict[str, Any],
    calendars: dict[str, Any],
    program_start: date,
) -> tuple[list[Any], list[Any]]:
    """The stand-ins of every external predecessor, and the links between them."""
    from trueppm_scheduler.engine import InvalidScheduleInput

    closed = [
        dataclasses.replace(
            t,
            calendar_id=str(rows[t.id].project_id),
            planned_start=None if t.actual_finish is not None else rows[t.id].early_start,
        )
        for t in predecessors
        if not t.duration and _is_complete(t)
    ]
    try:
        closed_at = _closed_milestone_instants(
            closed, {t.id for t in closed if rows[t.id].has_sf_in}, calendars, program_start
        )
    except (ValueError, OverflowError) as exc:
        raise InvalidScheduleInput(EXTERNAL_LINKS_REFUSED_DETAIL) from exc
    tasks: list[Any] = []
    deps: list[Any] = []
    for t in predecessors:
        row = rows[t.id]
        pinned, links = _stand_ins(row, t, str(row.project_id), closed_at.get(t.id))
        tasks += pinned
        deps += links
    return tasks, deps


#: The quantities a predecessor can hold. The late dates and the floats come from the
#: backward pass, which reads this project's own finish and successors.
_FORWARD_QUANTITIES = frozenset({"early_start", "early_finish", "scheduled_start"})


@dataclasses.dataclass(frozen=True)
class _Imposed:
    """What the external links alone impose: the engine's pass and the bounds it gave."""

    project: Any
    result: Any
    #: The open leaf tasks an external link reaches.
    held_ids: set[str]
    #: Leaf task id to the start-no-earlier-than date its external links impose.
    floors: dict[str, date]
    #: Fixed one-day tasks, and their links to the tasks they hold.
    anchors: list[Any]
    anchor_deps: list[Any]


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
    #: The earliest member's start: the one project start of the program pass.
    program_start: date
    status_date: date
    #: Predecessor leaf id to the stored links it stands for.
    links_by_leaf: dict[tuple[str, str, str], list[Dependency]]

    def _works_between(self, start: date, end: date) -> bool:
        """Whether this project works any day from ``start`` up to, not including, ``end``.

        The engine compares a start constraint with the project start after moving both
        to a working day, so with none in between it treats the two as one floor.
        """
        own_calendar = self.calendars[self.own_calendar_id]
        return any(
            own_calendar.is_working_day(date.fromordinal(day))
            for day in range(start.toordinal(), end.toordinal())
        )

    def impose(self, tasks: Iterable[Any], sf_linked: Collection[str] = ()) -> _Imposed | None:
        """Schedule only the external links into ``tasks`` and read what they impose.

        ``tasks`` are this project's leaf tasks, and ``sf_linked`` the ids of those with a
        start-to-finish link from inside it. A finished one is left out, because no
        predecessor moves it. Beside each held task the pass carries two one-day probes,
        one behind its start-side links and one behind its finish-side links, so each
        side's bound is read on its own. A bound does not depend on the held task's
        duration, which is why a what-if can keep these after it changes one.
        """
        from trueppm_scheduler.engine import InvalidScheduleInput, schedule
        from trueppm_scheduler.models import Project as SchedProject
        from trueppm_scheduler.models import Task as SchedTask

        into: dict[str, list[Any]] = {}
        for dep in self.leaf_deps:
            into.setdefault(dep.successor_id, []).append(dep)
        held = [
            dataclasses.replace(t, calendar_id=self.own_calendar_id, planned_start=None)
            for t in tasks
            if t.id in into and not _is_complete(t)
        ]
        if not held:
            return None
        held_deps = [d for t in held for d in into[t.id]]

        probes: dict[str, Any] = {}
        probe_deps = []
        for dep in held_deps:
            side = "start" if _bounds_start(dep) else "finish"
            probe_id = f"{side}:{dep.successor_id}"
            probes[probe_id] = SchedTask(
                id=probe_id, name="", duration=_ONE_DAY, calendar_id=self.own_calendar_id
            )
            probe_deps.append(dataclasses.replace(dep, successor_id=probe_id))

        # A milestone in a member that starts after the program: the program pass holds it
        # at its own project's start as a constraint, except behind a start-to-finish
        # link. The copy carries that constraint, so the instant read is the one stored;
        # the held task itself does not, so a derivation never cites it.
        if self._works_between(self.program_start, self.project_start):
            for task in held:
                links = into[task.id]
                if (
                    task.duration
                    or task.id in sf_linked
                    or any(str(d.dep_type) == "SF" for d in links)
                ):
                    continue
                probe_id = f"opens:{task.id}"
                probes[probe_id] = dataclasses.replace(
                    task, id=probe_id, planned_start=self.project_start
                )
                probe_deps += [dataclasses.replace(d, successor_id=probe_id) for d in links]

        starts = [d for t in self.stand_ins for d in (t.planned_start, t.actual_start) if d]
        try:
            network = SchedProject(
                id="external-links",
                name="",
                # Early enough to bind nothing, a lead included: only the links may place
                # a held task or a probe.
                start_date=min([self.program_start, self.project_start, *starts])
                + min([timedelta(), *(d.lag for d in held_deps)]),
                tasks=[*self.stand_ins, *held, *probes.values()],
                dependencies=[*self.stand_in_deps, *held_deps, *probe_deps],
                calendar=self.calendars[self.own_calendar_id],
                calendars=self.calendars,
            )
            result = schedule(network)
        except (ValueError, OverflowError) as exc:
            raise InvalidScheduleInput(EXTERNAL_LINKS_REFUSED_DETAIL) from exc

        placed = {t.id: t for t in result.tasks}
        floors: dict[str, date] = {}
        anchors: list[Any] = []
        anchor_deps: list[Any] = []
        for task in held:
            # A start-to-finish link keeps its type: the engine takes the project start
            # off a task that has one.
            has_sf = any(str(d.dep_type) == "SF" for d in into[task.id])
            day: date | None
            if task.duration:
                start, finish = placed.get(f"start:{task.id}"), placed.get(f"finish:{task.id}")
                floor = start.early_start if start is not None else None
                day = finish.early_finish if finish is not None else None
                kind = "SF" if has_sf else "FF"
            else:
                floor, day, kind = self._milestone_bounds(
                    placed.get(f"opens:{task.id}", placed[task.id]), has_sf=has_sf
                )
            if floor is not None:
                floors[task.id] = floor
            if day is not None:
                anchor, link = self._anchor(task, day, kind)
                anchors.append(anchor)
                anchor_deps.append(link)
        return _Imposed(network, result, {t.id for t in held}, floors, anchors, anchor_deps)

    def _milestone_bounds(
        self, placed: Any, *, has_sf: bool
    ) -> tuple[date | None, date | None, str]:
        """``(floor, anchor day, link type)`` that put a milestone back on its instant.

        An anchor that ends on the midnight the milestone sits on reads as the end of that
        day, or as the start of the next working one when the day is not worked. A
        milestone at the start of a day that follows a worked one (behind a start-to-start
        link) needs a floor to say so. The engine drops a floor that is no later than the
        project start, so there a start-to-start link from the day before, lagged a day,
        says it. On the project start itself the milestone needs no help, unless a recorded
        start before it would take over.
        """
        instant = placed.milestone_link_on
        day = _day_before(instant)
        own_calendar = self.calendars[self.own_calendar_id]
        # A milestone the pass's own start floors keeps the edge its links gave it.
        at_day_end = placed.milestone_at_day_end or getattr(
            placed, "milestone_link_at_day_end", False
        )
        by_floor = not at_day_end and own_calendar.is_working_day(day)
        if has_sf:
            return placed.early_start if by_floor else None, day, "SF"
        if not by_floor:
            return None, day, "FS"
        if not self._works_between(self.project_start, placed.early_start):
            if instant < max(self.project_start, placed.early_start):
                return None, day, "SS"
            if placed.actual_start is not None:
                return None, day, "SS"
        return placed.early_start, None, "FS"

    def _anchor(self, task: Any, day: date, kind: str) -> tuple[Any, Any]:
        """A one-day task fixed on ``day`` and the ``kind`` link holding ``task`` behind it.

        A start-to-finish link measures from the day *before* the anchor, which the one-day
        lag gives back. A start-to-start link is lagged a day too, to put a milestone at
        the *start* of the next day from an anchor that is over by then. So the anchor
        never finishes after the task it holds and cannot become the project finish.

        A future anchor is unfinished work on a start constraint. One before the project
        start, or not after the data date, is recorded as done: those two floors would
        otherwise move it, and the engine caps finished work at the data date.
        """
        from trueppm_scheduler.models import Dependency as SchedDependency
        from trueppm_scheduler.models import DependencyType
        from trueppm_scheduler.models import Task as SchedTask

        past = day < self.project_start or day <= self.status_date
        anchor = SchedTask(
            # A UUID like every other task id, so it is safe where ids reach a query.
            id=str(uuid5(NAMESPACE_OID, f"external-anchor:{task.id}")),
            name="Accepted dependency from another project",
            duration=_ONE_DAY,
            calendar_id=_EVERY_DAY,
            planned_start=None if past else day,
            actual_start=day if past else None,
            actual_finish=day if past else None,
            percent_complete=100.0 if past else 0.0,
        )
        return anchor, SchedDependency(
            predecessor_id=anchor.id,
            successor_id=task.id,
            dep_type=DependencyType(kind),
            lag=_ONE_DAY if kind in ("SF", "SS") else timedelta(),
        )


@dataclasses.dataclass(frozen=True)
class ProjectNetwork:
    """One project's engine input, with its accepted external predecessors held.

    ``graph`` and ``calendars`` are what to schedule. ``own_tasks`` are the same tasks
    before the start floors, which is what a what-if perturbs: it changes a task's own
    constraint, then calls :meth:`hold` to put the external one back.
    """

    db_tasks: list[Any]
    #: This project's stored links, before summary expansion.
    deps: list[Any]
    graph: SchedGraph
    own_tasks: list[Any]
    external: ExternalLinks | None
    imposed: _Imposed | None

    @property
    def calendars(self) -> dict[str, Any] | None:
        """The engine's per-task calendar registry: only the anchors use one."""
        if self.imposed is None or not self.imposed.anchors:
            return None
        assert self.external is not None  # an imposed hold comes from an external link
        return {_EVERY_DAY: self.external.calendars[_EVERY_DAY]}

    @property
    def anchor_ids(self) -> set[str]:
        """Ids of the anchors in ``graph``: engine input, never a task to report."""
        return {t.id for t in self.imposed.anchors} if self.imposed is not None else set()

    @property
    def own_dependencies(self) -> list[Any]:
        """``graph.dependencies`` without the anchors' links."""
        anchors = self.anchor_ids
        return [d for d in self.graph.dependencies if d.predecessor_id not in anchors]

    def own_ids(self, task_ids: Iterable[str]) -> list[str]:
        """``task_ids`` without the anchors, in order (a critical path, say)."""
        anchors = self.anchor_ids
        return [t for t in task_ids if t not in anchors]

    def task_cap(self, cap: int | None) -> int | None:
        """The engine's task cap, raised by the anchors: they are not the project's size."""
        return None if cap is None else cap + len(self.anchor_ids)

    def own_result(self, result: Any) -> Any:
        """``result`` with only this project's tasks and links, for a reader to report."""
        anchors = self.anchor_ids
        if not anchors:
            return result
        return dataclasses.replace(
            result,
            tasks=[t for t in result.tasks if t.id not in anchors],
            critical_path=self.own_ids(result.critical_path),
            driving_edges=[e for e in result.driving_edges if e.predecessor_id not in anchors],
        )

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
        """``tasks`` with every external start floor applied.

        The later of a task's own start-no-earlier-than and the hold wins, so a what-if
        that moves a held task earlier leaves it where the other project allows. The
        finish-side holds are links from the anchors, already in ``own_tasks``.
        """
        return _apply_floors(tasks, self.imposed)

    def derive(
        self, sched_project: Any, task_id: str, quantity: str, result: Any | None = None
    ) -> Any:
        """:func:`trueppm_scheduler.derive_value`, naming an external predecessor.

        To the engine a hold is a start-no-earlier-than nobody set, or a link from an
        anchor nobody can see. This replaces both with the links behind them, as the
        engine derived them in the external-only pass.
        """
        from trueppm_scheduler import schedule
        from trueppm_scheduler.derive import UnknownTaskError, derive_value

        anchors = self.anchor_ids
        if task_id in anchors:
            raise UnknownTaskError(f"Task {task_id!r} is not in the project.")
        if result is None:
            result = schedule(sched_project)
        derivation = derive_value(sched_project, task_id, quantity, result=result)
        if (
            self.imposed is None
            or task_id not in self.imposed.held_ids
            or quantity not in _FORWARD_QUANTITIES
        ):
            return derivation

        floor = self.imposed.floors.get(task_id)
        task = next(t for t in self.own_tasks if t.id == task_id)
        floored = floor is not None and (task.planned_start is None or task.planned_start < floor)

        def is_hold(c: Any) -> bool:
            return c.source_task_id in anchors or (floored and c.kind == "planned_start_snet")

        def held_at(d: Any, kinds: Collection[str] | None = None) -> bool:
            """Whether a hold set ``d``'s value: it binds, or ties with what does."""
            return (d.binding is not None and is_hold(d.binding)) or any(
                is_hold(c)
                and (kinds is None or c.kind in kinds)
                and c.imposed_date is not None
                and c.imposed_date.isoformat() == d.value
                for c in d.contributions
            )

        start = (
            derivation
            if quantity == "early_start"
            else derive_value(sched_project, task_id, "early_start", result=result)
        )
        # A finish-side bound is compared with the finish. Matching the start by date is
        # a coincidence, so there it counts only when the engine says it binds. A
        # milestone's start and finish are one instant.
        by_start = held_at(start, {"planned_start_snet"} if task.duration else None)
        own_link_binds = (
            derivation.binding is not None
            and derivation.binding.source_task_id is not None
            and not is_hold(derivation.binding)
        )
        held = (
            held_at(derivation) or (by_start and not own_link_binds)
            if quantity == "early_finish"
            else by_start
        )

        outside = derive_value(self.imposed.project, task_id, quantity, result=self.imposed.result)
        kept = [c for c in derivation.contributions if not is_hold(c)]
        if held and not task.duration and outside.value != derivation.value:
            # The links put this milestone before its project starts. The anchor carries
            # only the edge of the start day, so the start is what binds.
            held = False
            if derivation.binding is not None and is_hold(derivation.binding):
                start_term = next(
                    (
                        c
                        for c in kept
                        if c.imposed_date is not None
                        and c.imposed_date.isoformat() == derivation.value
                    ),
                    None,
                )
                # With no term on that date the cause is unknown, and it is reported as
                # unknown. The anchor cannot be cited, and the link did not give this date.
                bound = start_term and dataclasses.replace(start_term, is_binding=True)
                kept = [bound if bound is not None and c is start_term else c for c in kept]
                derivation = dataclasses.replace(derivation, binding=bound)
        if held:
            # The external-only pass explains the value.
            terms = [
                self._cite(c, task_id) if c.source_task_id else c
                for c in outside.contributions
                if c.source_task_id or c.is_binding
            ]
            return dataclasses.replace(
                derivation,
                binding=next((c for c in terms if c.is_binding), None),
                contributions=[
                    *(dataclasses.replace(c, is_binding=False) for c in kept if not c.is_binding),
                    *terms,
                ],
            )
        return dataclasses.replace(
            derivation,
            contributions=[
                *kept,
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


def _bounds_start(dep: Any) -> bool:
    """Whether a link bounds its successor's start (FS, SS) or its finish (FF, SF)."""
    return str(dep.dep_type) in ("FS", "SS")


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
    from django.db.models import Exists, OuterRef, Q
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
    # Only a link the program pass schedules counts: one from a backlog task, or from a
    # draft, trashed or other-program project, does not take a milestone off the project
    # start there, so it must not here.
    sf_in = Dependency.live.filter(
        successor_id=OuterRef("pk"),
        dep_type="SF",
        pending_acceptance=False,
        predecessor__in=Task.committed.all(),
        predecessor__project__in=_program_members(project.program_id),
    )
    held_by = (
        Task.committed.filter(match)
        .select_related("sprint")
        .annotate(has_sf_in=Exists(sf_in))
        .order_by(*ENGINE_TASK_ORDER)
    )
    rows = {str(t.pk): t for t in held_by}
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

    calendars = _network_calendars(project, calendar, {rows[tid].project_id for tid in used})
    # The earliest member's start: the one project start of the program pass.
    program_start = min(_program_members(project.program_id).values_list("start_date", flat=True))
    stand_ins, stand_in_deps = _pin_at_stored_dates(
        [leaf for leaf in leaves if leaf.id in used], rows, calendars, program_start
    )

    return ExternalLinks(
        links=links,
        undated=undated,
        leaf_deps=leaf_deps,
        stand_ins=stand_ins,
        stand_in_deps=stand_in_deps,
        calendars=calendars,
        own_calendar_id=str(project.pk),
        project_start=project.start_date,
        program_start=program_start,
        status_date=resolve_cpm_status_date(project),
        links_by_leaf=links_by_leaf,
    )


def _own_graph(project: Project, db_tasks: list[Any]) -> tuple[list[Any], list[Any], SchedGraph]:
    """This project's tasks as engine tasks, its stored links, and the graph of both."""
    sched_tasks = build_sched_tasks(
        db_tasks, suggest_approve=project.estimation_mode == EstimationMode.SUGGEST_APPROVE
    )
    deps = build_sched_deps(str(project.pk), {t.id for t in sched_tasks})
    return sched_tasks, deps, build_sched_graph(db_tasks, sched_tasks, deps)


def build_own_project_network(project: Project, db_tasks: list[Any]) -> ProjectNetwork:
    """The network of this project's own links, with the other projects left out.

    For a reader that asks only about those links; its dates are not the stored ones.
    Separate from :func:`build_project_network` rather than a flag on it because reading
    external links runs an engine pass (:func:`_closed_milestone_instants`), and a view
    built on this function must have no path to one: the throttle-coverage scan
    (``test_inline_compute_throttle_coverage``) reads calls, not argument values.

    Raises:
        InvalidScheduleInput: when the engine refuses the summary expansion.
    """
    _, deps, graph = _own_graph(project, db_tasks)
    return ProjectNetwork(
        db_tasks=db_tasks,
        deps=deps,
        graph=dataclasses.replace(graph, tasks=_apply_floors(graph.tasks, None)),
        own_tasks=graph.tasks,
        external=None,
        imposed=None,
    )


def build_project_network(
    project: Project, db_tasks: list[Any], calendar: Any, *, external_links: bool = True
) -> ProjectNetwork:
    """Build the network every single-project reader schedules.

    Args:
        project: The project, with the calendar relations its caller prefetched.
        db_tasks: Its ``Task.committed`` rows, ``sprint`` selected.
        calendar: Its composed engine calendar (``compose_project_calendar``).
        external_links: False answers with :func:`build_own_project_network`.

    Raises:
        InvalidScheduleInput: when the engine refuses the summary expansion or the
            accepted external links. A ``ValueError``: callers answer 400.
    """
    if not external_links:
        return build_own_project_network(project, db_tasks)
    sched_tasks, deps, graph = _own_graph(project, db_tasks)
    external = _load_external_links(project, sched_tasks, graph, calendar)
    sf_linked = {d.successor_id for d in graph.dependencies if str(d.dep_type) == "SF"}
    imposed = external.impose(graph.tasks, sf_linked) if external is not None else None
    if imposed is not None and imposed.anchors:
        # Last, so the simulation draws for this project's tasks exactly as without them.
        graph = dataclasses.replace(
            graph,
            tasks=[*graph.tasks, *imposed.anchors],
            dependencies=[*graph.dependencies, *imposed.anchor_deps],
        )
    return ProjectNetwork(
        db_tasks=db_tasks,
        deps=deps,
        graph=dataclasses.replace(graph, tasks=_apply_floors(graph.tasks, imposed)),
        own_tasks=graph.tasks,
        external=external,
        imposed=imposed,
    )
