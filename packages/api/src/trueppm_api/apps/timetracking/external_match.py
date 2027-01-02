"""Which task an issue in another system stands for, for one person (ADR-1813 §2).

A match is a link the project itself holds: its task push and the Jira import write one per
issue. Nothing is guessed from a title, because a wrong guess puts hours on the wrong task
without anyone noticing.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Collection
from uuid import UUID

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import InboundTaskLink


def matched_tasks(*, user_id: int, source: str, keys: Collection[str]) -> dict[str, UUID]:
    """The task each issue key stands for. One query, and none without keys.

    Only projects where the person is a Member or above today count: the roles that may log
    time there. A key that leads to no task, or to more than one, is left out.
    """
    if not keys:
        return {}
    projects = ProjectMembership.objects.filter(
        user_id=user_id, role__gte=Role.MEMBER, is_deleted=False, project__is_deleted=False
    ).values("project_id")
    found: dict[str, set[UUID]] = defaultdict(set)
    for key, task_id in (
        InboundTaskLink.objects.filter(
            project__in=projects,
            source=source,
            external_id__in=keys,
            is_deleted=False,
            task__is_deleted=False,
        )
        .order_by()
        .values_list("external_id", "task_id")
    ):
        found[key].add(task_id)
    return {key: next(iter(tasks)) for key, tasks in found.items() if len(tasks) == 1}
