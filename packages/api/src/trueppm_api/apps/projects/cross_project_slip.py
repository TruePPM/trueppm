"""Program slip policy on cross-project dependencies (ADR-1738, #676).

``Program.risk_slip_propagation`` and ``Program.risk_escalation_days`` say what a
program does when work in one project is a predecessor for work in another and that
predecessor is running late:

* ``none``: nothing is measured and nothing is shown.
* ``warn``: links are allowed; the program overview counts the ones waiting on a
  slipping task, and successor assignees are told by ``schedule_notices``.
* ``block``: as ``warn``, and a *new* link onto a slipping predecessor is refused.

**Slip** is the figure the task drawer and board card already show as the baseline
chip (``baseline_finish_variance_days``): the forecast finish against the finish in the
project's active baseline, in working time, reported in calendar days. No baseline
finish or no forecast finish means there is no plan to be late against, so the task is
not slipping. Finished work is not slipping either: it can no longer move.

Every door that creates or accepts a cross-project link calls
:func:`refuse_slipping_predecessor`. A link that already exists is never touched: that
includes one a lag or type edit sent back for consent (``Dependency.previously_accepted``)
and one that returns from the trash (``revive_dependency_tombstones``).
"""

from __future__ import annotations

from collections.abc import Collection, Iterable
from typing import TYPE_CHECKING, Any

from django.db.models import F, Q
from rest_framework.exceptions import APIException

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Program, Task


class CrossProjectSlipBlocked(APIException):
    """A new cross-project link was refused by the program's ``block`` policy.

    The body is identical for every caller. It names neither the predecessor nor its
    project and carries no date and no slip figure, because a program member may
    propose a link onto a task in a project they cannot open. ``threshold_days`` is
    the program's own setting, not a fact about the task.
    """

    status_code = 422
    default_code = "cross_project_slip_blocked"

    def __init__(self, *, threshold_days: int) -> None:
        noun = "day" if threshold_days == 1 else "days"
        message = (
            "This program blocks new cross-project links onto a task that is "
            f"{threshold_days} or more {noun} behind its baseline, and the predecessor "
            "is. Link it once the predecessor is back on plan, or ask a program manager "
            "to change the Risk & deps policy."
        )
        super().__init__(message)
        # Assigned after ``super().__init__`` because DRF turns every scalar in a detail
        # it is handed into an ``ErrorDetail`` string, which would send the integer
        # threshold as text.
        self.detail: Any = {
            "code": self.default_code,
            "detail": message,
            "threshold_days": threshold_days,
        }


def predecessor_slip_days(task_ids: Iterable[Any]) -> dict[Any, int]:
    """``{task_id: slip}`` in calendar days for the unfinished tasks that have both dates.

    Positive is late. The same comparison, reading and calendar as
    ``TaskSerializer.get_baseline_finish_variance_days``, so a refusal never disagrees
    with the chip on the predecessor. A task absent from the map has no measurable slip.

    A fixed number of queries whatever the number of tasks or projects: two, the phase
    readings when an unfinished task may be late, and the calendars when a finish on
    either side is at the start of its day.
    """
    from trueppm_api.apps.projects.models import BaselineTask, Task, TaskStatus
    from trueppm_api.apps.scheduling.calendars import project_sched_calendars
    from trueppm_api.apps.scheduling.finish_reading import (
        FINISH_READING_FIELDS,
        baselines_summaries_at_day_start,
        finish_shift_days,
        projects_live_summaries_at_day_start,
        task_finish_at_day_start,
    )

    ids = set(task_ids)
    if not ids:
        return {}
    base = {
        (row["baseline__project_id"], row["task_id"]): row
        for row in BaselineTask.objects.filter(
            task_id__in=ids,
            finish__isnull=False,
            baseline__is_active=True,
            baseline__is_deleted=False,
        ).values("task_id", "finish", "finish_at_day_start", "baseline_id", "baseline__project_id")
    }
    if not base:
        return {}
    tasks = [
        task
        for task in Task.objects.filter(
            pk__in={task_id for _, task_id in base},
            is_deleted=False,
            early_finish__isnull=False,
            actual_finish__isnull=True,
        )
        .exclude(Q(status=TaskStatus.COMPLETE) | Q(percent_complete__gte=100))
        .only("id", "project_id", "early_finish", *FINISH_READING_FIELDS)
        .order_by()
        if (task.project_id, task.pk) in base
    ]

    # A phase's edge of the day is its leaves' and is not on its own row. It can only
    # shorten or lengthen a slip by a non-working gap, so it is read only for a finish
    # that is not already earlier than the baseline.
    may_be_late = {
        task.pk
        for task in tasks
        if not task.is_milestone
        and task.early_finish is not None
        and (planned := base[(task.project_id, task.pk)]["finish"]) is not None
        and task.early_finish >= planned
    }
    live_phases: dict[Any, set[Any]] = {}
    base_phases: dict[Any, set[Any]] = {}
    if may_be_late:
        late = [task for task in tasks if task.pk in may_be_late]
        live_phases = projects_live_summaries_at_day_start({task.project_id for task in late})
        base_phases = baselines_summaries_at_day_start(
            {base[(task.project_id, task.pk)]["baseline_id"] for task in late}
        )
    readings: list[tuple[Any, Any, Any, Any]] = []
    for task in tasks:
        row = base[(task.project_id, task.pk)]
        base_at_start = row["finish_at_day_start"]
        at_start = task_finish_at_day_start(task)
        if task.pk in may_be_late:
            at_start = at_start or task.pk in live_phases[task.project_id]
            if task.pk in base_phases[row["baseline_id"]]:
                base_at_start = True
        readings.append(
            (
                task.pk,
                task.project_id,
                (row["finish"], base_at_start),
                (task.early_finish, at_start),
            )
        )
    calendars = project_sched_calendars(
        project_id for _, project_id, was, now in readings if was[1] or now[1]
    )
    return {
        task_id: finish_shift_days(was, now, calendars.get(str(project_id)))
        for task_id, project_id, was, now in readings
    }


def refuse_slipping_predecessor(predecessor: Task, successor: Task) -> None:
    """Raise :class:`CrossProjectSlipBlocked` when the program's policy refuses this link.

    Call it only after the caller has been authorized on both ends: a refusal says the
    predecessor is late, which a caller who may not reference it must not learn.

    Both ends of a cross-project link are in one program, so there is one policy to
    read and no side to choose between. It is read from the database on every call: a
    program admin's change applies to the next write. Links inside one project, and
    pairs that do not share a program, are not governed by it.
    """
    from trueppm_api.apps.projects.models import Project, SlipPropagation

    if predecessor.project_id == successor.project_id:
        return
    policies = {
        row["id"]: row
        for row in Project.objects.filter(
            pk__in=(predecessor.project_id, successor.project_id)
        ).values(
            "id",
            "program_id",
            "program__risk_slip_propagation",
            "program__risk_escalation_days",
        )
    }
    policy = policies.get(successor.project_id)
    upstream = policies.get(predecessor.project_id)
    if (
        policy is None
        or upstream is None
        or policy["program_id"] is None
        or policy["program_id"] != upstream["program_id"]
        or policy["program__risk_slip_propagation"] != SlipPropagation.BLOCK
    ):
        return
    threshold = policy["program__risk_escalation_days"]
    if predecessor_slip_days([predecessor.pk]).get(predecessor.pk, 0) >= threshold:
        raise CrossProjectSlipBlocked(threshold_days=threshold)


def slipping_link_count(program: Program, project_ids: Collection[Any]) -> int | None:
    """Accepted links of ``program`` still waiting on a slipping predecessor.

    ``None`` when the policy is ``none``: the program opted out, which is not the same
    as nothing slipping. ``project_ids`` is the caller's own projects; a link counts only
    with both ends among them, so the figure is always a subset of
    ``cross_project_link_count`` and discloses nothing about a project they cannot open.
    A link whose successor is finished no longer waits on anything and is not counted.
    """
    from trueppm_api.apps.projects.models import Dependency, SlipPropagation, TaskStatus

    if program.risk_slip_propagation == SlipPropagation.NONE:
        return None
    if not project_ids:
        return 0
    predecessors = list(
        Dependency.objects.filter(
            is_deleted=False,
            pending_acceptance=False,
            predecessor__project_id__in=project_ids,
            successor__project_id__in=project_ids,
        )
        .exclude(predecessor__project_id=F("successor__project_id"))
        .exclude(successor__status=TaskStatus.COMPLETE)
        .order_by()
        .values_list("predecessor_id", flat=True)
    )
    slips = predecessor_slip_days(predecessors)
    threshold = program.risk_escalation_days
    return sum(1 for task_id in predecessors if slips.get(task_id, 0) >= threshold)
