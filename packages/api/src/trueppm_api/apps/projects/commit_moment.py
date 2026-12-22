"""The commit moment: draft → active, and baseline v1 (#2963).

Nothing in the product marked *"this is the plan we agreed to."* A steering
committee could be shown today's plan but never *committed vs. actual*, because
there was no anchor to subtract from.

Committing is one transaction that does two things, and the design is explicit
that it is **not a lock**:

1. flips ``lifecycle`` draft → active, so the project joins the aggregates it was
   excluded from (#2962);
2. captures **baseline v1 automatically**, freezing the working calendar it was
   computed against (ADR-0845), superseding any baseline the draft already
   carried.

A draft in a program also becomes a member of that program's merged schedule. The
commit requests the recompute that needs, and when an accepted link from another
member binds the draft, v1 is captured from the merged dates rather than the draft's
own (ADR-0845, amendment 2026-12-21).

Authoring continues afterwards. What changes is that the plan starts having a
past — a structural edit to committed work carries a reason from here on
(``amend.py``, #2964), which is live: :func:`amend.is_amendable` keys on
``lifecycle == ACTIVE`` and ``TaskViewSet.perform_update`` records the reason and
notifies the people whose work moved.

**Two acts this module does not perform, and did claim to.** This docstring
previously listed four, adding "commits the sprints in range" and "tells the
people who have work in it". Neither has ever had a code path here: no sprint is
read or written, and no notification row is created (contrast ``amend.notify_amend``,
which does exactly that on the *edit* side using the same ``TaskResource``
audience). They are removed rather than softened — a module docstring that
inventories a transaction's effects is read as the contract, and #3129 found the
permission rationale on ``ProjectCommitView`` had already been written on top of
the notification half of this fiction. Committing plans to tell the assigned team
is a real gap and belongs to a notifications issue, not to a docstring.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from django.db import transaction
from django.db.models import F

if TYPE_CHECKING:
    # Unquoted in the signature below on purpose: `from __future__ import
    # annotations` makes every annotation lazy, so this stays type-only — and a
    # QUOTED annotation makes ruff think the import is unused and delete it,
    # which it did once already.
    from django.contrib.auth.models import User

from . import baselines
from .models import (
    Baseline,
    Dependency,
    Program,
    Project,
    ProjectLifecycle,
    Task,
)


class AlreadyCommitted(Exception):
    """The project is already active.

    Raised rather than silently re-committing: a second commit would capture a
    *second* v1 and quietly move the anchor every variance number is measured
    from, which is the one thing a baseline must never do.
    """


class CommitScheduleBusy(Exception):
    """No CPM slot came free for the merged pass v1 needs. Nothing was committed."""


class CommitScheduleRefused(Exception):
    """The program's merged schedule cannot be computed, so v1 has no dates to hold.

    Refused rather than captured from the draft's own dates: a commit happens once, so
    a wrong anchor is permanent while a refused commit can be repeated.
    """


@dataclass
class CommitResult:
    baseline: Baseline
    task_count: int
    #: Everyone with a resource assignment in the plan. Named for what it is —
    #: the audience a commit *concerns* — not for a delivery that does not
    #: happen (#3129). See :func:`_assigned_resource_ids`.
    assigned_resource_ids: list[str]


@transaction.atomic
def commit_project(project: Project, *, user: User | None) -> CommitResult:
    """Take the project from draft to active, capturing baseline v1.

    Atomic on purpose. A commit that flipped the lifecycle but failed to capture
    the baseline would leave a project claiming to be committed with nothing to
    measure against — worse than not committing at all, because the claim is
    visible and the gap is not.
    """
    # Re-read under the row lock: two clients pressing Commit at once must not
    # both pass the check and capture two "v1"s.
    locked = Project.objects.select_for_update().get(pk=project.pk)
    if locked.lifecycle != ProjectLifecycle.DRAFT:
        raise AlreadyCommitted(str(locked.pk))

    # Before the snapshot: the merged pass reads members through ``visible_projects``,
    # which drops a draft. A refusal below rolls this back with everything else.
    locked.lifecycle = ProjectLifecycle.ACTIVE
    locked.save(update_fields=["lifecycle", "server_version"])

    live_tasks = baselines.live_task_rows(locked.pk)
    if locked.program_id is not None:
        if _is_bound_by_another_project(locked.pk, locked.program_id):
            _use_merged_dates(live_tasks, locked.program_id)
        _enqueue_recompute(locked)
    has_cpm_dates = baselines.has_cpm_dates_for(live_tasks)

    # Stand down any incumbent active baseline before laying down v1 (#3129).
    #
    # A draft is fully writable, and `BaselineViewSet` is not lifecycle-gated, so
    # a project can already carry an active baseline by the time anyone commits
    # it. `Baseline` has a partial unique constraint on (project) WHERE is_active,
    # so creating a second active row raised IntegrityError — a 500 on the only
    # transition that can take a project out of draft at all (#3127 made
    # `lifecycle` read-only), which is unrecoverable from the client.
    #
    # Deactivated, never deleted: the incumbent is somebody's captured snapshot
    # and baseline history is kept forever. This is the same "deactivate the rest,
    # then activate mine" sequence `BaselineActivateView` runs, and it is inside
    # this function's `@transaction.atomic` so the two writes cannot interleave
    # with a concurrent activate — the row lock taken above is on the project.
    Baseline.objects.filter(project=locked, is_active=True).update(is_active=False)

    baseline = Baseline.objects.create(
        project=locked,
        name="Baseline v1",
        created_by=user if user is not None and user.is_authenticated else None,
        is_active=True,
        has_cpm_dates=has_cpm_dates,
        **baselines.calendar_snapshot(locked),
    )
    # One capture (ADR-1477): the same snapshot a taken v(n+1) writes.
    baselines.snapshot_tasks(baseline, live_tasks)

    return CommitResult(
        baseline=baseline,
        task_count=len(live_tasks),
        assigned_resource_ids=_assigned_resource_ids(locked),
    )


def _enqueue_recompute(project: Project) -> None:
    """Request the pass that makes the project part of its program's schedule.

    The project itself is enough. It is a member now, so its request escalates to the
    program pass, which also refreshes the other members' float against the finish the
    newcomer may have moved.
    """
    from trueppm_api.apps.scheduling.models import ScheduleRequestReason
    from trueppm_api.apps.scheduling.services import enqueue_recalculate

    enqueue_recalculate(str(project.pk), reason=ScheduleRequestReason.TASK_CHANGE)


def _is_bound_by_another_project(project_id: Any, program_id: Any) -> bool:
    """Whether an accepted link from a committed member of the program drives this plan.

    Inbound links only: a baseline stores early dates, which depend on predecessors and
    never on what follows. A link from another draft is not in the merged graph.
    """
    from .lifecycle import exclude_draft_projects

    inbound = Dependency.live.filter(
        pending_acceptance=False,
        successor__project_id=project_id,
        predecessor__project__program_id=program_id,
        predecessor__project__is_deleted=False,
    ).exclude(predecessor__project_id=F("successor__project_id"))
    return exclude_draft_projects(inbound, "predecessor__project").exists()


def _use_merged_dates(rows: list[dict[str, Any]], program_id: Any) -> None:
    """Overwrite the snapshot ``rows`` with the dates the program pass will store.

    The same graph and the same write-back helper as that pass, held in memory: the
    task rows themselves are left for the pass to write. Rows the pass does not
    schedule (backlog, epics) keep what they have.

    Raises:
        CommitScheduleBusy: no CPM slot came free on this process.
        CommitScheduleRefused: the engine refuses the merged graph.
    """
    from trueppm_scheduler.engine import SchedulerError

    from trueppm_api.apps.scheduling import cpm_admission
    from trueppm_api.apps.scheduling.tasks import apply_program_result

    from . import program_schedule

    with cpm_admission.cpm_slot() as admitted:
        if not admitted:
            raise CommitScheduleBusy(str(program_id))
        try:
            # No task-count ceiling: it would make a large program's drafts impossible
            # to commit, where the on-read view it bounds has a fallback.
            graph = program_schedule.gather_program_schedule(
                Program.objects.get(pk=program_id), enforce_max=False
            )
        except SchedulerError as exc:
            raise CommitScheduleRefused(str(program_id)) from exc
        if graph.result is None:
            return
        apply_program_result(graph)
    for row in rows:
        task: Task | None = graph.db_task_by_id.get(str(row["id"]))
        if task is None or str(task.pk) not in graph.result_map:
            continue
        row["early_start"] = task.early_start
        row["early_finish"] = task.early_finish
        row["_span_start"] = task.scheduled_start or task.early_start
        row["duration"] = task.duration
        row["milestone_at_day_end"] = task.milestone_at_day_end


def _assigned_resource_ids(project: Project) -> list[str]:
    """Everyone with a resource assignment in the plan.

    Deliberately ``TaskResource``, not ``Task.assignee``: capacity, utilization
    and every sprint-capacity number reads ``TaskResource.units`` first, and a bare
    assignee is at most an estimate that may never reach the person at all. Addressing
    ``assignee`` would name the wrong set of people as having work in the plan.

    This is the audience a commit *concerns*, and the caller may say so — it is
    not a record of anyone having been told. Nothing here notifies (#3129).

    ``.active()`` (#3572): by its own reasoning above this is a capacity read —
    it counts who is carrying load in the plan — so a deactivated person, whose
    assignment rows are retained only for audit, is not in it. That is the line
    against the notification audiences in ``config_notice`` and ``amend``, which
    stay unfiltered: those decide who *receives* something, which is an access
    question and belongs to #3584.
    """
    from trueppm_api.apps.resources.models import TaskResource

    return [
        str(rid)
        for rid in TaskResource.objects.active()
        .filter(task__project_id=project.pk, task__is_deleted=False)
        .values_list("resource_id", flat=True)
        .distinct()
    ]
