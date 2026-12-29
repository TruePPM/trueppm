"""What a project's running sprint looks like today: goal, days left, scope added since it began.

One owner, among the server reads, for two rules:

* **Days left** (health-summary and My Work) is counted on the project's own clock
  (``project_today``), never the server's or the reader's, so two people in different
  zones read the same number from those reads.
* **What a scope-change row did to the sprint** (:func:`scope_change_effect`, used by
  health-summary and scope-changes). "Added after start" is an *accepted* injection. A
  pending one is not in the commitment yet (ADR-0102), so it is counted apart and never
  folded in.

The Board does not read these: it counts on the client, with the reader's date.

Deliberately absent: velocity, points, completion and any figure computed across
projects. These facts are for finding the sprint that needs attention, not for
comparing teams. Goal and scope changes are not ADR-0104 signals: every project member,
Viewer included, already reads both on the sprint's own endpoints. Callers must pass
only projects the reader is a live member of.
"""

from __future__ import annotations

from collections.abc import Collection
from datetime import date
from typing import TYPE_CHECKING, Any, Literal

from django.db.models import Count

from trueppm_api.apps.projects.models import (
    Methodology,
    ScopeChangeKind,
    ScopeChangeStatus,
    Sprint,
    SprintScopeChange,
    SprintState,
)

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Project

ScopeEffect = Literal["added", "pending", "removed", "rejected"]


def scope_change_effect(kind: str, status: str) -> ScopeEffect | None:
    """What one ``SprintScopeChange`` row did to the sprint, or ``None`` for nothing.

    A slip moves dates on work already committed, and a reverted row no longer applies,
    so neither changes scope.
    """
    if kind == ScopeChangeKind.SLIP or status == ScopeChangeStatus.REVERTED:
        return None
    if kind == ScopeChangeKind.REMOVAL:
        return "removed"
    if status == ScopeChangeStatus.PENDING:
        return "pending"
    if status == ScopeChangeStatus.REJECTED:
        return "rejected"
    return "added"


def sprint_days_left(finish_date: date, today: date) -> int | None:
    """Calendar days until the sprint's last day: 0 on it, ``None`` once it has passed.

    Never negative: a sprint still open after its finish date has *ended and was not
    closed*, which is a different statement from "minus three days left".
    """
    left = (finish_date - today).days
    return left if left >= 0 else None


def _scope_counts(sprint_ids: Collection[Any]) -> dict[Any, dict[ScopeEffect, int]]:
    """``sprint_id -> effect -> rows`` in one grouped query."""
    counts: dict[Any, dict[ScopeEffect, int]] = {}
    if not sprint_ids:
        return counts
    rows = (
        SprintScopeChange.objects.filter(sprint_id__in=list(sprint_ids))
        # Meta.ordering would otherwise join the GROUP BY and split every group.
        .order_by()
        .values_list("sprint_id", "kind", "status")
        .annotate(n=Count("id"))
    )
    for sprint_id, kind, status, n in rows:
        effect = scope_change_effect(kind, status)
        if effect is not None:
            bucket = counts.setdefault(sprint_id, {})
            bucket[effect] = bucket.get(effect, 0) + n
    return counts


def sprint_state_by_project(projects: Collection[Project]) -> dict[Any, dict[str, Any] | None]:
    """``project.pk -> sprint state`` for many projects, in three queries at any count.

    ``None`` means the project runs no sprints (its effective methodology is waterfall);
    an empty ``active_sprints`` means it does and none is running. The two are kept apart
    so a reader never has to guess which one a missing sprint is.

    ``active_sprints`` is a list because one active sprint per project is a check at
    activation, not a database constraint: an import can carry two. All are returned, in
    the sprint list's own order, rather than one being picked silently.

    ``projects`` must arrive with ``program`` joined, which the inherited methodology and
    iteration label read.
    """
    from trueppm_api.apps.projects.iteration_label import resolve_effective_iteration_label
    from trueppm_api.apps.projects.methodology import resolve_effective_methodology
    from trueppm_api.apps.scheduling.services import project_today
    from trueppm_api.apps.workspace.models import Workspace

    if not projects:
        return {}
    workspace = Workspace.load()
    states: dict[Any, dict[str, Any] | None] = {}
    todays: dict[Any, date] = {}
    for project in projects:
        if resolve_effective_methodology(project, workspace=workspace) == Methodology.WATERFALL:
            states[project.pk] = None
            continue
        states[project.pk] = {
            "iteration_label": resolve_effective_iteration_label(project, workspace=workspace),
            "active_sprints": [],
        }
        todays[project.pk] = project_today(project, workspace=workspace)

    sprints = list(
        Sprint.objects.filter(
            project_id__in=list(todays), state=SprintState.ACTIVE, is_deleted=False
        )
        .order_by("start_date", "name", "id")
        .values_list("project_id", "id", "name", "goal", "finish_date")
    )
    counts = _scope_counts([row[1] for row in sprints])
    for project_id, sprint_id, name, goal, finish_date in sprints:
        state = states[project_id]
        if state is None:  # pragma: no cover - the query names only sprint-running projects
            continue
        effects = counts.get(sprint_id, {})
        days_left = sprint_days_left(finish_date, todays[project_id])
        state["active_sprints"].append(
            {
                "id": str(sprint_id),
                "name": name,
                "goal": goal,
                "finish_date": finish_date.isoformat(),
                "days_left": days_left,
                "ended_not_closed": days_left is None,
                "added_after_start": effects.get("added", 0),
                "pending_additions": effects.get("pending", 0),
            }
        )
    return states
