"""Queue the one forecast a project is owed before anybody asks for it.

Two kinds of project promise a forecast they do not have yet:

* One just filled from a template. The template preview showed a P80, so the project
  has to show one too (#5650). ``templates.apply`` decides this and records it as
  ``result_summary.first_forecast``, which is also what the client reads to say that a
  forecast is on its way.
* A sample whose newest run is a synthesized history row. Those carry percentiles but
  no distribution, so the chart over them has no curve to draw (#5651).

Called at the end of a schedule recalculation, because a run is measured against the
CPM dates: one taken earlier has no finish to compare with and reads as stale as soon
as the recalculation lands. That also makes it recoverable without an outbox of its own
(ADR-1430 gives the simulation none): the recalculation is durable, and the debt is
derived from stored state, so a lost dispatch is settled by the next recalculation.
"""

from __future__ import annotations

import logging
from collections.abc import Iterable
from datetime import timedelta
from typing import Any

from celery.exceptions import SoftTimeLimitExceeded
from django.conf import settings
from django.utils import timezone

logger = logging.getLogger(__name__)

#: How long after a template was applied its first forecast is still owed. Past this the
#: person has moved on, and an unasked run on some later edit would be a surprise.
FIRST_FORECAST_WINDOW = timedelta(hours=1)

#: How long a refused or failed run keeps another from being queued, so a project the
#: engine refuses does not queue one more failure on every recalculation.
RETRY_AFTER_FAILURE = timedelta(days=1)


def may_record_forecast(project_id: Any, user_id: Any) -> bool:
    """Whether ``user_id`` may own a stored run on the project (Scheduler+, #1502)."""
    from trueppm_api.apps.access.models import ProjectMembership, Role

    return (
        user_id is not None
        and ProjectMembership.objects.filter(
            project_id=project_id,
            project__is_deleted=False,
            user_id=user_id,
            user__is_active=True,
            is_deleted=False,
            role__gte=Role.SCHEDULER,
        ).exists()
    )


def _owed_to(project: Any) -> Any:
    """The user the owed run is attributed to, or ``None`` when nothing is owed."""
    from django.db.models import BooleanField, ExpressionWrapper, Q

    from trueppm_api.apps.access.models import ProjectMembership, Role
    from trueppm_api.apps.projects.models import TemplateApplication, TemplateApplicationStatus
    from trueppm_api.apps.scheduling.models import MonteCarloRun

    latest = (
        MonteCarloRun.objects.filter(project_id=project.pk)
        .order_by("-taken_at")
        # Whether there is a curve, not the curve: this runs on every recalculation.
        .values(
            "triggered_by_id",
            has_distribution=ExpressionWrapper(
                Q(distribution__isnull=False), output_field=BooleanField()
            ),
        )
        .first()
    )
    if latest is None:
        applied_by: Any = (
            TemplateApplication.objects.filter(
                project_id=project.pk,
                status=TemplateApplicationStatus.SUCCESS,
                result_summary__first_forecast=True,
                completed_at__gte=timezone.now() - FIRST_FORECAST_WINDOW,
            )
            .values_list("applied_by_id", flat=True)
            .first()
        )
        return applied_by if may_record_forecast(project.pk, applied_by) else None
    if not project.is_sample or latest["has_distribution"]:
        return None
    # The author the seed gave the history, so the newest run reads like the others.
    if may_record_forecast(project.pk, latest["triggered_by_id"]):
        return latest["triggered_by_id"]
    return (
        ProjectMembership.objects.filter(
            project_id=project.pk,
            project__is_deleted=False,
            is_deleted=False,
            user__is_active=True,
            role__gte=Role.SCHEDULER,
        )
        .order_by("-role", "pk")
        .values_list("user_id", flat=True)
        .first()
    )


def queue_owed_forecasts(project_ids: Iterable[Any]) -> int:
    """Queue a Monte Carlo run for each project that is owed one; return how many.

    Follow-up work of a recalculation that already succeeded, so the only thing it raises
    is ``SoftTimeLimitExceeded``: any other failure must not turn good dates into a retry.
    """
    queued = 0
    for project_id in project_ids:
        try:
            queued += _queue_if_owed(project_id)
        except SoftTimeLimitExceeded:
            raise
        except Exception:
            logger.exception("owed forecast: could not queue a run for project %s", project_id)
    return queued


def _queue_if_owed(project_id: Any) -> bool:
    from django.db.models import Q

    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.scheduling.views import MC_TASK_NAME, _enqueue_monte_carlo_on_commit
    from trueppm_api.apps.taskruns.models import TaskRun, TaskRunStatus

    project = (
        Project.objects.filter(pk=project_id, is_deleted=False, is_archived=False)
        .only("id", "is_sample")
        .first()
    )
    if project is None:
        return False
    user_id = _owed_to(project)
    if user_id is None:
        return False
    if TaskRun.objects.filter(
        Q(status__in=(TaskRunStatus.PENDING, TaskRunStatus.RUNNING))
        | Q(
            status=TaskRunStatus.FAILED,
            created_at__gte=timezone.now() - RETRY_AFTER_FAILURE,
        ),
        project_id=project.pk,
        task_name=MC_TASK_NAME,
    ).exists():
        return False
    task_run = TaskRun.objects.create(
        task_name=MC_TASK_NAME,
        project=project,
        initiated_by_id=user_id,
        status=TaskRunStatus.PENDING,
    )
    _enqueue_monte_carlo_on_commit(
        task_run_id=str(task_run.pk),
        project_id=str(project.pk),
        # Not explicit, so the worker picks the most runs this project's size admits.
        n_simulations=settings.MC_SIMULATION_CAP or 1_000,
        n_explicit=False,
        user_id=user_id,
        persist=True,
    )
    return True
