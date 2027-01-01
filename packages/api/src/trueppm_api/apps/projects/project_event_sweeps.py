"""Scheduled notices for conditions no single write causes: overdue and over budget (#3016).

Both sweeps record a :class:`NotificationEpisode` for every instance of the condition,
whether or not anyone asked to hear about it, and notify only when a row is new. A
member who turns a row on is therefore not sent the backlog. The episode row is
deleted once the condition ends, so the next time it starts is a new notice. An
archived or draft project's rows are left alone, so restoring it repeats nothing.
"""

from __future__ import annotations

from datetime import date, timedelta
from typing import Any

from django.db import transaction
from django.db.models import Exists, OuterRef, Q, QuerySet
from django.db.models.functions import JSONObject, Least

#: Episodes opened per overdue run. The sweep is hourly, so a larger backlog drains
#: over the following runs.
OVERDUE_BATCH_SIZE = 500
#: A task that has been late for longer than this is recorded silently. It bounds the
#: first run after an upgrade, which finds every task that is already overdue.
OVERDUE_NOTICE_MAX_AGE = timedelta(days=3)
#: Projects priced per call of the cost service.
BUDGET_CHUNK_SIZE = 200
#: The dates and size a person sets on a task. A recalculation writes none of them on a
#: leaf, so a change here is a re-plan and a moved ``early_finish`` alone is not.
_PLAN_FIELDS = ("planned_start", "deadline", "duration")


def _live_projects() -> QuerySet[Any]:
    from trueppm_api.apps.projects.lifecycle import visible_projects
    from trueppm_api.apps.projects.models import Project

    return visible_projects(Project.objects.filter(is_deleted=False, is_archived=False))


def _overdue_body(row: dict[str, Any], today: date) -> str:
    """Say why the task is late, naming a date only when a person set it.

    The computed finish is not named: a recalculation may already have moved it, so
    it need not be the day the task was planned to finish.
    """
    task = f'"{row["name"]}" in {row["project__name"]}'
    deadline = row["deadline"]
    if deadline is not None and deadline < today:
        return f"{task} is not complete and its deadline was {deadline.isoformat()}."
    return f"{task} is not complete and its scheduled finish has passed."


@transaction.atomic
def sweep_overdue_tasks() -> int:
    """Notify assignees of tasks that have just become overdue.

    A task is late here when it is not complete and either its computed finish
    (:func:`scheduling.services.overdue_q`, what the project summary counts) or its
    deadline is before its project's today. The deadline is needed because CPM never
    forecasts remaining work into the past: with no status date, every recalculation
    moves a late task's finish to today or later, so a project that is recalculated
    daily can hold a task that is weeks late and never match ``overdue_q``.

    For the same reason a finish that is no longer in the past does not end an
    episode, or the notice would repeat after every recalculation. An episode ends
    when the task is complete or leaves the schedule, or when a person changed its
    plan (:data:`_PLAN_FIELDS`) and it is no longer late.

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
    from trueppm_api.apps.projects.models import Task, TaskStatus
    from trueppm_api.apps.projects.program_rollup import task_is_cpm_rollup_expr
    from trueppm_api.apps.scheduling.services import overdue_q, project_todays, today_q

    todays = project_todays(_live_projects().values("pk"))
    unfinished = Task.committed.exclude(status=TaskStatus.COMPLETE)
    late = overdue_q(todays) | today_q(todays, "deadline__lt")
    kind = NotificationEpisodeKind.TASK_OVERDUE
    episodes = NotificationEpisode.objects.filter(kind=kind)
    # No leaf test here: the phase expression names the outer table and cannot sit in
    # a subquery, and an episode kept for a row that became a phase sends nothing.
    same_episode = unfinished.annotate(
        _plan=JSONObject(**{field: field for field in _PLAN_FIELDS})
    ).filter(Q(_plan=OuterRef("plan")) | late, pk=OuterRef("subject_id"))
    episodes.filter(project_id__in=_live_projects().values("pk")).exclude(
        Exists(same_episode)
    ).delete()
    overdue = unfinished.filter(late).annotate(
        _is_phase=task_is_cpm_rollup_expr(),
        # At least one of the two is past, so the earlier one is when it became late.
        _late_since=Least("deadline", "early_finish"),
    )
    overdue = overdue.filter(_is_phase=False, is_subtask=False)

    started = list(
        overdue.filter(assignee_id__isnull=False)
        .exclude(Exists(episodes.filter(subject_id=OuterRef("pk"))))
        # Newest first, so a task that just became overdue never waits behind a backlog.
        .order_by("-_late_since", "pk")
        .values(
            "pk", "project_id", "assignee_id", "name", "project__name", "_late_since", *_PLAN_FIELDS
        )[:OVERDUE_BATCH_SIZE]
    )
    if not started:
        return 0
    # A concurrent run that got here first makes this raise and roll the whole run
    # back, notices included, which is what keeps them to one each.
    NotificationEpisode.objects.bulk_create(
        [
            NotificationEpisode(
                kind=kind,
                subject_id=row["pk"],
                project_id=row["project_id"],
                plan={field: row[field] for field in _PLAN_FIELDS},
            )
            for row in started
        ]
    )
    recent = [
        row
        for row in started
        if row["_late_since"] >= todays[row["project_id"]] - OVERDUE_NOTICE_MAX_AGE
    ]
    if not recent:
        return 0
    members = set(
        ProjectMembership.objects.filter(
            project_id__in={row["project_id"] for row in recent},
            user_id__in={row["assignee_id"] for row in recent},
            user__is_active=True,
            project__is_deleted=False,
            is_deleted=False,
        ).values_list("project_id", "user_id")
    )
    return create_event_notifications_multi_project(
        event_type=NotificationEventType.TASK_OVERDUE,
        rows=[
            (
                row["assignee_id"],
                row["project_id"],
                _notice_subject(f"Overdue: {row['name']}"),
                _overdue_body(row, todays[row["project_id"]]),
                row["pk"],
            )
            for row in recent
            if (row["project_id"], row["assignee_id"]) in members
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
    episodes.filter(project_id__in=_live_projects().values("pk")).exclude(
        subject_id__in=over
    ).delete()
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
        project__is_deleted=False,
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
