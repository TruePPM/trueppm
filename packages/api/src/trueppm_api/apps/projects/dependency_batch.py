"""One loaded dependency graph shared by every link of a bulk write.

``DependencySerializer`` validates a link against the links already stored. For one link
it reads them from the database. A batch hands it a :class:`DependencyBatchGraph`
instead: each project or program graph the batch touches is loaded once, and every
accepted link is added to it, so a later row sees the earlier ones as it would have in
the database.

The engine is asked about each whole graph a fixed number of times: once before the
first link, once after the last (:meth:`DependencyBatchGraph.confirm`), and for the path
of the first few circular links. Adding a link never repairs a graph the engine refuses,
so when the final graph passes, every link in it would have passed on its own. In
between, :mod:`~trueppm_api.apps.projects.link_index` finds the links that cannot be
added, and the engine words each refusal from the few stored links involved.
"""

from __future__ import annotations

import dataclasses
from collections.abc import Iterable, Mapping
from typing import TYPE_CHECKING, Any

from trueppm_scheduler import (
    MAX_EXPANDED_EDGES,
    CyclicDependencyError,
    InvalidScheduleInput,
    find_cycle,
)

from trueppm_api.apps.projects.link_index import LeafIndex, Reachability
from trueppm_api.apps.projects.models import Project, project_span_days
from trueppm_api.apps.scheduling.graph_guard import TypedEdge, expand_typed_edges

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Dependency

#: Circular links of one batch reported with their full path. A later one is reported as
#: the loop already stored, if there is one, or else as the link itself, there and back,
#: the way the engine names a link that overlaps itself.
MAX_NAMED_CYCLES = 8


@dataclasses.dataclass(frozen=True)
class CircularLink:
    """A proposed link that would close a loop."""

    #: Task ids along the loop, the first repeated at the end.
    path: list[str]
    children_map: dict[str, list[str]]


@dataclasses.dataclass(frozen=True)
class ConflictingLink:
    """A proposed link whose summary expansion the engine refuses.

    ``links`` and ``children_map`` are the part of the graph the engine words the refusal
    from (see :meth:`~trueppm_api.apps.projects.link_index.LeafIndex.conflict`).
    """

    links: list[TypedEdge]
    children_map: dict[str, list[str]]


class LinkGraph:
    """The live links whose predecessor is in scope, and the scope's outline."""

    def __init__(
        self,
        links: list[TypedEdge],
        children_map: dict[str, list[str]],
        endpoints: Iterable[str],
    ) -> None:
        self.links = links
        self.children_map = children_map
        self._endpoints = endpoints
        self._opened = False
        self._grown = False
        #: The engine's refusal of the graph as stored, whatever is added to it.
        self._refusal: str | None = None
        #: A loop already in the graph as stored.
        self.loop: list[str] | None = None
        #: Whether the graph as stored expands to its leaves.
        self._expands = True
        #: Whether :meth:`passes` asks the engine to expand the graph.
        self._confirms_expansion = True
        self._leaves: LeafIndex | None = None
        self._reach: Reachability | None = None
        self._too_wide: str | None = None

    def _open(self) -> None:
        """Ask the engine about the graph as stored, once, and build the lookups."""
        if self._opened:
            return
        self._opened = True
        try:
            self.loop = self._find_cycle()
        except InvalidScheduleInput as exc:
            self._refusal = str(exc)
            return
        self._expands = self._expansion_passes()
        self._leaves = LeafIndex(self.links, self.children_map)
        if self.loop is None:
            self._reach = Reachability(self.links, self.children_map, self._endpoints)

    def _find_cycle(self, *added: TypedEdge) -> list[str] | None:
        """The engine's cycle check. Sorted, so its input does not depend on row order."""
        pairs = sorted((p, s) for p, s, _, _ in self.links)
        pairs.extend((p, s) for p, s, _, _ in added)
        return find_cycle(pairs, children_map=self.children_map).cycle

    def _expansion_passes(self) -> bool:
        if not self.children_map:
            return True
        try:
            expand_typed_edges(self.links, self.children_map)
        except (InvalidScheduleInput, CyclicDependencyError):
            return False
        return True

    def closes_loop(self, link: TypedEdge) -> bool:
        """Whether the graph holds a loop once ``link`` is in it.

        Raises:
            InvalidScheduleInput: The engine cannot check the graph with ``link`` in it.
        """
        self._open()
        if self._refusal is not None:
            raise InvalidScheduleInput(self._refusal)
        too_wide = self._too_wide_with(link)
        if too_wide is not None:
            raise InvalidScheduleInput(too_wide)
        return self._reach is None or self._reach.closes_loop(link[0], link[1])

    def _too_wide_with(self, link: TypedEdge) -> str | None:
        """The engine's refusal when ``link`` takes the graph past its size limit."""
        if not self.children_map or self._leaves is None:
            return None
        if self._leaves.pairs + self._leaves.width(link) <= MAX_EXPANDED_EDGES:
            return None
        if self._too_wide is None:
            try:
                self._find_cycle(link)
            except InvalidScheduleInput as exc:
                self._too_wide = str(exc)
        return self._too_wide

    def loop_path(self, link: TypedEdge) -> list[str]:
        """The engine's path for the loop ``link`` closes."""
        return self._find_cycle(link) or self.short_path(link)

    def short_path(self, link: TypedEdge) -> list[str]:
        """The loop already stored, or else ``link`` there and back."""
        return self.loop or [link[0], link[1], link[0]]

    def conflict(self, link: TypedEdge) -> ConflictingLink | None:
        """What stops ``link`` from being expanded beside the links already here.

        A graph that did not expand as stored is not this link's to answer for, so there
        only a refusal the link causes by itself counts.
        """
        if not self.children_map or self._leaves is None:
            return None
        found = self._leaves.conflict(link, alone=not self._expands)
        return None if found is None else ConflictingLink(*found)

    @property
    def expands(self) -> bool:
        """Whether the graph as stored expands to its leaves, once it has been opened."""
        return self._expands

    def leave_expansion_unconfirmed(self) -> None:
        """Keep :meth:`passes` to the cycle check from here on."""
        self._confirms_expansion = False

    def add(self, link: TypedEdge) -> None:
        """Add an accepted link."""
        self.links.append(link)
        self._grown = True
        if self._leaves is not None:
            self._leaves.add(link)
        if self._reach is not None:
            self._reach.add(link[0], link[1])

    def passes(self) -> bool:
        """Whether the engine takes the graph as it now is, where it took it as stored."""
        if not self._grown or not self._opened or self._refusal is not None:
            return True
        # A link is held to the size limit in the graph it is judged in, so only links
        # judged in their own project take a program past it. The program is then too
        # large to check, which refuses a later cross-project link and none of these.
        too_large = self._leaves is not None and self._leaves.pairs > MAX_EXPANDED_EDGES
        try:
            if self.loop is None and self._find_cycle():
                return False
        except InvalidScheduleInput:
            return too_large
        if too_large or not self._expands or not self._confirms_expansion:
            return True
        return self._expansion_passes()


class DependencyBatchGraph:
    """The graphs one bulk write validates its links against.

    Built after the endpoints' row locks are taken (see
    ``DependencySerializer._lock_endpoints_before_graph_check``), because everything it
    loads must be read after them. ``project_of`` names exactly the locked tasks. A link
    with any other endpoint is not covered, and the serializer validates it from the
    database, taking the lock itself.
    """

    def __init__(self, project_of: Mapping[str, Any]) -> None:
        self._project_of = project_of
        self._program_of: dict[Any, Any] = dict(
            Project.objects.filter(pk__in=set(project_of.values())).values_list("pk", "program_id")
        )
        self._projects: dict[Any, LinkGraph] = {}
        self._programs: dict[Any, LinkGraph | None] = {}
        self._crosses: dict[Any, bool] = {}
        self._spans: dict[Any, int] = {}
        self._cycles_named = 0

    # -- what the serializer reads -------------------------------------------------

    def covers(self, *task_ids: Any) -> bool:
        """Whether every task here was locked before the graphs were loaded."""
        return all(str(t) in self._project_of for t in task_ids)

    def project_graph(self, project_id: Any) -> LinkGraph:
        """The project's own links and outline."""
        from trueppm_api.apps.projects import serializers

        if project_id not in self._projects:
            task_ids, children_map = serializers._load_project_tasks_and_children_map(project_id)
            self._projects[project_id] = LinkGraph(
                serializers._live_links_from(task_ids), children_map, self._project_of
            )
        return self._projects[project_id]

    def program_graph(self, project_id: Any) -> LinkGraph | None:
        """The merged graph of the project's program, or ``None`` outside a program."""
        from trueppm_api.apps.projects import serializers

        program_id = self._program_of.get(project_id)
        if program_id is None:
            return None
        if program_id not in self._programs:
            graph = None
            members = list(
                Project.objects.filter(program_id=program_id, is_deleted=False).values_list(
                    "id", flat=True
                )
            )
            if members:
                task_ids, children_map = serializers._load_program_tasks_and_children_map(members)
                graph = LinkGraph(
                    serializers._live_links_from(task_ids), children_map, self._project_of
                )
            self._programs[program_id] = graph
        return self._programs[program_id]

    def crosses(self, project_id: Any) -> bool:
        """Whether a live link joins this project to another one."""
        from trueppm_api.apps.projects import serializers

        if project_id not in self._crosses:
            self._crosses[project_id] = serializers._has_cross_project_link(project_id)
        return self._crosses[project_id]

    def span_days(self, project_id: Any) -> int:
        """The project's stored span, including the links this batch has added."""
        if project_id not in self._spans:
            self._spans[project_id] = project_span_days(project_id)
        return self._spans[project_id]

    def judge(self, link: TypedEdge) -> CircularLink | ConflictingLink | None:
        """What refuses ``link`` against the graph as the batch has left it, if anything.

        The scopes and their order are those of ``DependencySerializer._check_no_cycle``:
        a same-project link is checked in its project, and in the merged program too once
        the project has a cross-project link; a cross-project link is checked in the
        program. A loop already elsewhere in the program does not refuse a same-project
        link.

        Raises:
            InvalidScheduleInput: The engine cannot check the graph with ``link`` in it.
        """
        project_id = self._project_of[link[0]]
        if project_id != self._project_of[link[1]]:
            merged = self.program_graph(project_id)
            graph = merged if merged is not None else self.project_graph(project_id)
            circular = graph.closes_loop(link)
        else:
            graph = self.project_graph(project_id)
            circular = graph.closes_loop(link)
            program = self.program_graph(project_id) if self.crosses(project_id) else None
            if not circular and program is not None:
                graph = program
                circular = graph.closes_loop(link) and graph.loop is None
        if circular:
            return CircularLink(self._path(graph, link), graph.children_map)
        return graph.conflict(link)

    def _path(self, graph: LinkGraph, link: TypedEdge) -> list[str]:
        if self._cycles_named >= MAX_NAMED_CYCLES:
            return graph.short_path(link)
        self._cycles_named += 1
        return graph.loop_path(link)

    # -- the batch's own links -----------------------------------------------------

    def record(self, dependency: Dependency) -> None:
        """Add a link that was just saved to every graph already loaded.

        A graph loaded later reads the link from the database.
        """
        pred, succ = str(dependency.predecessor_id), str(dependency.successor_id)
        link: TypedEdge = (pred, succ, dependency.dep_type, dependency.lag)
        pred_project = dependency.predecessor.project_id
        succ_project = dependency.successor.project_id
        program = self._programs.get(self._program_of.get(pred_project))
        if pred_project in self._projects:
            project = self._projects[pred_project]
            project.add(link)
            # A link judged in the program is not compared with the project's own links
            # when the program did not expand as stored, so the project's expansion is
            # not this batch's to answer for either.
            in_program = pred_project != succ_project or self._crosses.get(pred_project)
            if in_program and program is not None and not program.expands:
                project.leave_expansion_unconfirmed()
        if program is not None:
            program.add(link)
        if pred_project != succ_project:
            self._crosses[pred_project] = self._crosses[succ_project] = True
        elif pred_project in self._spans:
            self._spans[pred_project] += abs(dependency.lag)

    def confirm(self) -> bool:
        """Whether the engine takes every graph with the batch's links in it."""
        loaded = [*self._projects.values(), *(g for g in self._programs.values() if g)]
        return all(graph.passes() for graph in loaded)
