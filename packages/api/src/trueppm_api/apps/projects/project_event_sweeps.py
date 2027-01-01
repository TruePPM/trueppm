"""Scheduled notices for conditions no single write causes: overdue and over budget (#3016).

Both sweeps record a :class:`NotificationEpisode` for every instance of the condition,
whether or not anyone asked to hear about it, and notify only when a row is new. A
member who turns a row on is therefore not sent the backlog. The episode row is
deleted once the condition ends, so the next time it starts is a new notice.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from django.db import transaction
from django.db.models import Exists, OuterRef, QuerySet

#: Episodes opened per overdue run. The sweep is hourly, so a larger backlog drains
#: over the following runs.
OVERDUE_BATCH_SIZE = 500
#: A task whose finish is further back than this is recorded silently. It bounds the
#: first run after an upgrade, which finds every task that is already overdue.
OVERDUE_NOTICE_MAX_AGE = timedelta(days=3)
#: Projects priced per call of the cost service.
BUDGET_CHUNK_SIZE = 200


def _live_projects() -> QuerySet[Any]:
    from trueppm_api.apps.projects.lifecycle import visible_projects
    from trueppm_api.apps.projects.models import Project

    return visible_projects(Project.objects.filter(is_deleted=False, is_archived=False))


@transaction.atomic
def sweep_overdue_tasks() -> int:
    """Notify assignees of tasks that have just become overdue.

    Overdue is :func:`scheduling.services.overdue_q` over the same leaf rows the
    project summary counts as late.

    Returns:
        The number of notices created.
    """
    from trueppm_api.apps.access.models import ProjectMembership
    from trueppm_api.apps.notifications.models import (
        NotificationEpisode,
        NotificationEpisodeKind,
        NotificationEventType,
    )
    from trueppm_api.apps.notifications.services import (
        create_event_notifications_multi_project,
    )
    from trueppm_api.apps.projects.commitment_risk import _notice_subject
    from trueppm_api.apps.projects.models import Task
    from trueppm_api.apps.projects.program_rollup import task_is_cpm_rollup_expr
    from trueppm_api.apps.scheduling.services import overdue_q, project_todays

    todays = project_todays(_live_projects().values("pk"))
    late = Task.committed.filter(overdue_q(todays), is_deleted=False)
    kind = NotificationEpisodeKind.TASK_OVERDUE
    episodes = NotificationEpisode.objects.filter(kind=kind)
    # No leaf test here: the phase expression names the outer table and cannot sit in
    # a subquery, and an episode kept for a row that became a phase sends nothing.
    episodes.exclude(subject_id__in=late.values("pk")).delete()
    overdue = late.annotate(_is_phase=task_is_cpm_rollup_expr()).filter(
        _is_phase=False, is_subtask=False
    )

    started = list(
        overdue.filter(assignee_id__isnull=False)
        .exclude(Exists(episodes.filter(subject_id=OuterRef("pk"))))
        # Newest first, so a task that just became overdue never waits behind a backlog.
        .order_by("-early_finish", "pk")
        .values_list("pk", "project_id", "assignee_id", "name", "early_finish", "project__name")[
            :OVERDUE_BATCH_SIZE
        ]
    )
    if not started:
        return 0
    # A concurrent run that got here first makes this raise and roll the whole run
    # back, notices included, which is what keeps them to one each.
    NotificationEpisode.objects.bulk_create(
        [
            NotificationEpisode(kind=kind, subject_id=pk, project_id=project_id)
            for pk, project_id, *_ in started
        ]
    )
    recent = [
        (pk, project_id, assignee_id, name, finish, project_name)
        for pk, project_id, assignee_id, name, finish, project_name in started
        # overdue_q's ``early_finish__lt`` never matches NULL; the test is for the type checker.
        if finish is not None and finish >= todays[project_id] - OVERDUE_NOTICE_MAX_AGE
    ]
    if not recent:
        return 0
    members = set(
        ProjectMembership.objects.filter(
            project_id__in={row[1] for row in recent},
            user_id__in={row[2] for row in recent},
            user__is_active=True,
            is_deleted=False,
        ).values_list("project_id", "user_id")
    )
    return create_event_notifications_multi_project(
        event_type=NotificationEventType.TASK_OVERDUE,
        rows=[
            (
                assignee_id,
                project_id,
                _notice_subject(f"Overdue: {name}"),
                f'"{name}" in {project_name} was due to finish on {finish.isoformat()}.',
                pk,
            )
            for pk, project_id, assignee_id, name, finish, project_name in recent
            if (project_id, assignee_id) in members
        ],
    )


@transaction.atomic
def sweep_budget_alerts() -> int:
    """Notify Project Managers and Admins when actual cost first passes the budget.

    Actual cost is the figure the cost endpoint serves (labor plus expenses). The
    budget is readable at Project Manager and up, so nobody below is told. The Time &
    cost area switched off stops the sweep.

    Returns:
        The number of notices created.
    """
    from trueppm_api.apps.access.models import ProjectMembership, Role
    from trueppm_api.apps.notifications.models import (
        NotificationEpisode,
        NotificationEpisodeKind,
        NotificationEventType,
    )
    from trueppm_api.apps.notifications.services import (
        create_event_notifications_multi_project,
    )
    from trueppm_api.apps.projects.commitment_risk import _notice_subject
    from trueppm_api.apps.projects.cost import project_cost_facts
    from trueppm_api.apps.workspace.models import Workspace

    if Workspace.objects.filter(singleton_key=1, time_cost_enabled=False).exists():
        return 0
    budgeted = dict(_live_projects().filter(budget__gt=0).values_list("pk", "name"))
    ids = list(budgeted)
    over: set[Any] = set()
    for start in range(0, len(ids), BUDGET_CHUNK_SIZE):
        facts = project_cost_facts(ids[start : start + BUDGET_CHUNK_SIZE])
        over.update(
            pid
            for pid, cost in facts.items()
            if cost.budget is not None and cost.actual_cost > cost.budget
        )
    kind = NotificationEpisodeKind.BUDGET_EXCEEDED
    episodes = NotificationEpisode.objects.filter(kind=kind)
    episodes.exclude(subject_id__in=over).delete()
    started = over - set(episodes.values_list("subject_id", flat=True))
    if not started:
        return 0
    NotificationEpisode.objects.bulk_create(
        [NotificationEpisode(kind=kind, subject_id=pid, project_id=pid) for pid in started]
    )
    recipients = ProjectMembership.objects.filter(
        project_id__in=started,
        role__gte=Role.ADMIN,
        user__is_active=True,
        is_deleted=False,
    ).values_list("user_id", "project_id")
    return create_event_notifications_multi_project(
        event_type=NotificationEventType.BUDGET_EXCEEDED,
        rows=[
            (
                user_id,
                project_id,
                _notice_subject(f"Over budget: {budgeted[project_id]}"),
                # No figures: this text is also emailed.
                f"Actual cost on {budgeted[project_id]} has passed its budget.",
                None,
            )
            for user_id, project_id in recipients
        ],
    )
