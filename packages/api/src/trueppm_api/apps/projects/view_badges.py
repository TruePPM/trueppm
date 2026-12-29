"""Live-state facts for the project view tabs (#1465).

Served as ``view_badges`` on ``GET /projects/{id}/status-summary/`` and only when the
caller asks, so a user who has not opted in costs no query.
"""

from __future__ import annotations

from typing import Any

from django.db.models import Q
from rest_framework.request import Request

from trueppm_api.apps.projects.health_band import health_count_filters
from trueppm_api.apps.projects.models import Sprint, SprintState
from trueppm_api.apps.projects.program_rollup import task_is_cpm_rollup_expr
from trueppm_api.apps.projects.services import annotate_wip_breach, sprint_trend_points
from trueppm_api.apps.projects.signal_privacy_services import can_read_signal
from trueppm_api.apps.scheduling.services import overdue_q, project_today


def view_badge_facts(
    request: Request, project: Any, columns: list[dict[str, Any]]
) -> dict[str, Any]:
    """The sprint, board and schedule facts one project's tabs can badge.

    The sprint's day is calendar position and visible to any member. Its trend is
    points burned against the ideal line, and it is held to the ``velocity`` signal
    ceiling: a caller below it gets ``trend_points: null``, the same answer as
    "nothing to measure yet", so the badge cannot reveal which it is. This is
    deliberately stricter than ADR-0104 requires, which does not treat burn charts
    as a governed signal; a pace verdict on a tab is close enough to velocity to
    gate it anyway.
    """
    today = project_today(project)

    sprint_facts = None
    sprint = (
        Sprint.objects.filter(project=project, state=SprintState.ACTIVE, is_deleted=False)
        .order_by("finish_date", "pk")
        .first()
    )
    if sprint is not None:
        snapshot = sprint.burn_snapshots.order_by("-snapshot_date").first()
        day, trend = sprint_trend_points(
            sprint, snapshot.remaining_points if snapshot else 0, today
        )
        measurable = snapshot is not None and (sprint.committed_points or 0) > 0
        sprint_facts = {
            "day": day,
            "total": (sprint.finish_date - sprint.start_date).days + 1,
            "trend_points": (
                trend if measurable and can_read_signal(request, project.pk, "velocity") else None
            ),
        }

    wip_over = any(
        col["breach"] == "over" or any(lane.get("breach") == "over" for lane in col["lanes"])
        for col in annotate_wip_breach(project.pk, columns)
    )

    critical: Q = health_count_filters()[1]
    critical_overdue_count = (
        project.tasks.filter(is_deleted=False)
        .annotate(_is_phase=task_is_cpm_rollup_expr())
        .filter(critical & overdue_q({project.pk: today}))
        .count()
    )

    return {
        "sprint": sprint_facts,
        "wip_over": wip_over,
        "critical_overdue_count": critical_overdue_count,
    }
