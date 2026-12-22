"""One loaded dependency graph shared by every link of a bulk write.

``DependencySerializer`` validates a link against the links already stored. For one link
it reads them from the database. A batch hands it a :class:`DependencyBatchGraph`
instead: each project or program graph the batch touches is loaded once, and every
accepted link is added to it, so a later row sees the earlier ones as it would have in
the database.

The checks themselves stay in the serializer and the engine. What this module adds is
:meth:`DependencyBatchGraph.clears`, which runs those engine checks once over a run of
links. Adding a link never repairs a graph the engine refuses, so when a run passes as a
whole, each link in it passes on its own and needs no check of its own. When a run does
not pass, the run is shortened, down to a single link, which the serializer then checks
and words exactly as it does for the single-link endpoint.
"""

from __future__ import annotations

import dataclasses
from collections.abc import Mapping, Sequence
from typing import TYPE_CHECKING, Any

from trueppm_scheduler import CyclicDependencyError, InvalidScheduleInput, find_cycle

from trueppm_api.apps.projects.models import Project, project_span_days
from trueppm_api.apps.scheduling.graph_guard import TypedEdge, expand_typed_edges

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Dependency


@dataclasses.dataclass
class LinkGraph:
    """The live links whose predecessor is in scope, and the scope's outline."""

    links: list[TypedEdge]
    children_map: dict[str, list[str]]

    def accepts(self, added: Sequence[TypedEdge], *, expand: bool) -> bool:
        """Whether the engine takes this graph with ``added`` in it.

        ``expand`` also runs the summary expansion, which reads link types and lags.
        """
        links = [*self.links, *added]
        try:
            if find_cycle([(p, s) for p, s, _, _ in links], children_map=self.children_map).cycle:
                return False
            if expand and self.children_map:
                expand_typed_edges(links, self.children_map)
        except (InvalidScheduleInput, CyclicDependencyError, OverflowError):
            return False
        return True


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
        self._proposed: list[TypedEdge | None] = []
        self._position = 0
        self._run = 1
        self._cleared: frozenset[TypedEdge] = frozenset()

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
                serializers._live_links_from(task_ids), children_map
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
                graph = LinkGraph(serializers._live_links_from(task_ids), children_map)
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

    # -- the batch's own links -----------------------------------------------------

    def propose(self, links: Sequence[TypedEdge | None]) -> None:
        """Set the links about to be validated, in order.

        ``None`` marks a row whose type or lag is not yet known to be valid. It is left
        out of every run and checked on its own if it reaches the graph checks at all.
        """
        self._proposed = [e if e is not None and self._joinable(e) else None for e in links]
        self._position = 0
        self._run = max(1, len(links))
        self._cleared = frozenset()

    def start(self, position: int) -> None:
        """Move to the link at ``position`` of the proposed ones."""
        self._position = position

    def clears(self, link: TypedEdge) -> bool:
        """Whether ``link`` is known to pass the cycle and summary-expansion checks.

        ``False`` means "not shown here", never "refused". The caller then runs the
        checks for this link alone, which decide it and word any refusal.
        """
        if link in self._cleared:
            return True
        size = min(self._run, len(self._proposed) - self._position)
        while size > 1:
            stop = self._position + size
            run = [e for e in self._proposed[self._position : stop] if e is not None]
            if link not in run:
                break
            if self._accepts_run(run):
                self._cleared = frozenset(run)
                self._run = size * 2
                return True
            size //= 2
        self._run = 1
        return False

    def record(self, dependency: Dependency) -> None:
        """Add a link that was just saved to every graph already loaded.

        A graph loaded later reads the link from the database.
        """
        pred, succ = str(dependency.predecessor_id), str(dependency.successor_id)
        link: TypedEdge = (pred, succ, dependency.dep_type, dependency.lag)
        pred_project = dependency.predecessor.project_id
        succ_project = dependency.successor.project_id
        if pred_project in self._projects:
            self._projects[pred_project].links.append(link)
        program = self._programs.get(self._program_of.get(pred_project))
        if program is not None:
            program.links.append(link)
        if pred_project != succ_project:
            self._crosses[pred_project] = self._crosses[succ_project] = True
        elif pred_project in self._spans:
            self._spans[pred_project] += abs(dependency.lag)
        if link in self._cleared:
            # Shown for one copy of the link: a second is a duplicate and needs its own.
            self._cleared -= {link}
        else:
            # The cleared run was shown to pass without this link in the graph.
            self._cleared = frozenset()
            self._run = 2

    # -- internals -----------------------------------------------------------------

    def _joinable(self, link: TypedEdge) -> bool:
        """Whether ``link`` stays inside one project or one program."""
        pred, succ, _, _ = link
        if pred == succ or not self.covers(pred, succ):
            return False
        pred_project, succ_project = self._project_of[pred], self._project_of[succ]
        if pred_project == succ_project:
            return True
        program_id = self._program_of.get(pred_project)
        return program_id is not None and program_id == self._program_of.get(succ_project)

    def _accepts_run(self, run: list[TypedEdge]) -> bool:
        """Whether every graph a link of ``run`` is checked against takes the whole run.

        The scopes mirror ``DependencySerializer._check_no_cycle``: a same-project link
        is checked in its project, and in the merged program too once the project has a
        cross-project link; a cross-project link is checked in the program. A
        cross-project link of this run counts as already there, which can only add a
        check.
        """
        by_project: dict[Any, list[TypedEdge]] = {}
        internal: set[Any] = set()
        crossing: set[Any] = set()
        for link in run:
            pred_project = self._project_of[link[0]]
            succ_project = self._project_of[link[1]]
            by_project.setdefault(pred_project, []).append(link)
            if pred_project == succ_project:
                internal.add(pred_project)
            else:
                crossing |= {pred_project, succ_project}

        merged: dict[Any, Any] = {self._program_of[p]: p for p in crossing}
        for project_id in internal:
            program_id = self._program_of.get(project_id)
            in_program = program_id is not None and (
                program_id in merged or self.crosses(project_id)
            )
            if in_program:
                merged[program_id] = project_id
            graph = self.project_graph(project_id)
            if not graph.accepts(by_project[project_id], expand=not in_program):
                return False
        for program_id, project_id in merged.items():
            program = self.program_graph(project_id)
            added = [
                link
                for member, links in by_project.items()
                if self._program_of.get(member) == program_id
                for link in links
            ]
            if program is None or not program.accepts(added, expand=True):
                return False
        return True
