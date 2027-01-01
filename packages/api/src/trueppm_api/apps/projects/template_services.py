"""Dispatch and undo for template application (ADR-0789, #2729).

Every caller goes through :func:`enqueue_template_apply` — nothing calls the Celery
task directly. Same rule, same reason as ``scheduling/services.py::enqueue_recalculate``:
a direct ``.delay()`` at the view layer commits the database change and then loses
the task if the broker is down, which is precisely the failure the outbox exists to
prevent.
"""

from __future__ import annotations

import logging
from typing import TYPE_CHECKING, Any, cast

from django.db import connection, transaction
from django.utils import timezone
from rest_framework.exceptions import APIException

from trueppm_api.apps.projects.restructure_hooks import (
    broadcast_tasks_restructured_and_recalc,
)

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import (
        Project,
        ProjectTemplate,
        TemplateApplication,
    )

logger = logging.getLogger(__name__)

#: ``code`` on the ``409`` when a retired template is applied or previewed.
TEMPLATE_RETIRED_CODE = "template_retired"


class TemplateRetired(APIException):
    """A retired template was applied or previewed (ADR-1720).

    ``409`` and not ``404``: the row is still readable by id, and the caller, often
    retrying a failed apply, needs to know that trying again cannot help.
    """

    status_code = 409
    default_code = TEMPLATE_RETIRED_CODE

    def __init__(self, name: str) -> None:
        super().__init__(
            detail={
                "code": TEMPLATE_RETIRED_CODE,
                "detail": f"“{name}” has been retired and can no longer be applied.",
            }
        )


def refuse_retired_template(template: ProjectTemplate) -> None:
    """Raise :class:`TemplateRetired` when ``template`` is closed to new applications."""
    if template.retired_at is not None:
        raise TemplateRetired(template.name)


#: ``code`` on the ``409`` when an apply of this template with a different choice of
#: phases is still being written.
APPLY_IN_PROGRESS_CODE = "apply_in_progress"


class ApplyInProgress(APIException):
    """An application still in flight stands in the way of this one.

    Either the same template with other phases left out (adopting it would hand the
    caller phases they asked to leave out, and a second job would seed the shared ones
    twice), or a different template heading for a project that is still empty (both
    would be written, as two unconnected plans in one outline).
    """

    status_code = 409
    default_code = APPLY_IN_PROGRESS_CODE

    def __init__(self, name: str, *, other_template: bool = False) -> None:
        reason = "" if other_template else " with a different choice of phases"
        super().__init__(
            detail={
                "code": APPLY_IN_PROGRESS_CODE,
                "detail": (
                    f"“{name}” is already being applied to this project{reason}. "
                    "Wait for it to finish, then undo it or apply again."
                ),
            }
        )


def template_versions(template: ProjectTemplate) -> list[ProjectTemplate]:
    """Every version in ``template``'s supersede chain, newest first, itself included.

    One query for any chain length. A successor always keeps its predecessor's name and
    pool (``_name_collision`` and ``_supersede_refusal``), so the candidates are the rows
    sharing both; ``supersedes`` then decides which of them are this chain. Two rows that
    share a name without a link between them are different templates.
    """
    from trueppm_api.apps.projects.models import ProjectTemplate

    rows = {
        row.pk: row
        for row in ProjectTemplate.objects.filter(
            name=template.name, program_id=cast("Any", template.program_id), is_published=True
        ).defer("structure")
    }
    chain = {template.pk}
    # Both directions until nothing is added: a row joins by superseding a member, or by
    # being superseded by one.
    grew = True
    while grew:
        grew = False
        for row in rows.values():
            linked = row.supersedes_id in chain or any(
                rows[pk].supersedes_id == row.pk for pk in chain if pk in rows
            )
            if row.pk not in chain and linked:
                chain.add(row.pk)
                grew = True
    return sorted(
        (rows[pk] for pk in chain if pk in rows), key=lambda row: row.version, reverse=True
    )


def retire_template(template: ProjectTemplate, *, retired_by: Any) -> None:
    """Withdraw ``template`` and every earlier version of it from the gallery (ADR-1720).

    The earlier versions go with it because the gallery offers the newest version that is
    not retired: stamping only this row would put the version it replaced back in front of
    every PM, which is the opposite of what retiring asks for. A *later* version is left
    alone, so retiring an old row never takes down its replacement.

    Idempotent. The rows are locked first, so two concurrent calls write one audit event.
    An application already accepted still runs: it was admitted before the retirement, and
    failing it would strand the project it was meant to fill.
    """
    from trueppm_api.apps.projects.models import ProjectTemplate
    from trueppm_api.apps.workspace.models import AuditEventType
    from trueppm_api.apps.workspace.services import record_audit_event

    with transaction.atomic():
        ids = [row.pk for row in template_versions(template) if row.version <= template.version]
        locked = list(
            ProjectTemplate.objects.select_for_update()
            .filter(pk__in=ids, retired_at__isnull=True)
            .order_by("pk")
            .values_list("pk", "version")
        )
        if not locked:
            return
        now = timezone.now()
        ProjectTemplate.objects.filter(pk__in=[pk for pk, _ in locked]).update(
            retired_at=now, updated_at=now
        )
        record_audit_event(
            event_type=AuditEventType.TEMPLATE_RETIRED,
            actor=retired_by,
            target_type="project_template",
            target_id=template.pk,
            target_label=f"{template.name} v{template.version}",
            metadata={
                "version": template.version,
                "retired_versions": sorted(version for _, version in locked),
            },
        )


def enqueue_template_apply(
    template: ProjectTemplate,
    project: Project,
    *,
    applied_by: Any = None,
    excluded_phases: list[dict[str, str]] | None = None,
) -> TemplateApplication:
    """Record the adoption and queue the seeding job.

    The ``TemplateApplication`` row is written **inside the caller's transaction**
    and the dispatch is deferred to ``transaction.on_commit``. That ordering is the
    whole durability story: a row that commits without its task is recoverable (the
    drain finds it), while a task that fires before its row commits would look up an
    application that does not exist yet.

    Returns the application immediately — the Start sheet polls it and never blocks
    on seeding (issue §2).

    Adopts a live application (#3015): when this template already has a
    ``pending`` or ``running`` application to this project, that row is returned and
    nothing is queued, the convention every other job-creating ``enqueue_*`` helper
    follows (``enqueue_project_export`` and siblings). Two applies of one template in
    flight at once would seed its structure into the project twice, which is a
    duplicate to undo rather than adoption history. A *different* template applied
    to a project that has rows is a supported flow and still queues, and so does
    re-applying a template whose earlier application has finished.

    A different template is refused while another is in flight and the project is
    still empty (#5581): the second caller cannot have seen the first one's rows, and
    a reloaded page or an API client has no other way to learn of it. A per-project
    advisory lock and then the template row lock serialize concurrent requests, so
    the second one sees the first one's row instead of racing past it.

    ``excluded_phases`` is the output of ``resolve_excluded_phases``, never raw input.
    A live application is adopted only when it leaves out the same rows; otherwise this
    raises :class:`ApplyInProgress`, as does the empty-project case above.
    """
    from trueppm_api.apps.access.permissions import assert_project_not_archived
    from trueppm_api.apps.projects.models import (
        ProjectTemplate,
        Task,
        TemplateApplication,
        TemplateApplicationStatus,
    )

    # Archived is lifecycle state, not authority — a property of the target plan, so
    # it holds regardless of who is calling (#3354). This module's contract is that
    # *every* caller comes through here, which makes it the one place the check
    # cannot be routed around; `ProjectTemplateViewSet.apply` repeats it so the
    # refusal arrives before any row is written (ADR-0184 defense-in-depth).
    assert_project_not_archived(project)

    # Two templates share no row to lock, and the Project row is too hot (below), so
    # applies to one project serialize on an advisory lock. Taken before the template
    # lock everywhere, and released at commit.
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))",
            [f"template-apply:{project.pk}"],
        )

    # Held until the caller's transaction commits (ATOMIC_REQUESTS for the view), so a
    # concurrent apply of the same template blocks here until this one's row is
    # visible. Not the Project row: that one is drawn on by every synced write in the
    # project (the sync_seq allocator), and a template row is cold.
    # Read back under the lock: a retirement that committed first is seen here.
    refuse_retired_template(
        ProjectTemplate.objects.select_for_update()
        .only("pk", "name", "retired_at")
        .get(pk=template.pk)
    )
    in_flight = TemplateApplication.objects.filter(
        project=project,
        status__in=[TemplateApplicationStatus.PENDING, TemplateApplicationStatus.RUNNING],
    ).order_by("-created_at")
    live = in_flight.filter(template=template).first()
    excluded = excluded_phases or []
    if live is not None:
        if live.excluded_phases != excluded:
            raise ApplyInProgress(template.name)
        return live

    # In flight is read before the rows: a job that commits between the two reads
    # leaves rows to be seen, never a gap that lets both templates into an empty plan.
    other = in_flight.first()
    if other is not None and not Task.objects.filter(project=project, is_deleted=False).exists():
        raise ApplyInProgress(other.template_name, other_template=True)

    application = TemplateApplication.objects.create(
        template=template,
        template_name=template.name,
        template_version=template.version,
        project=project,
        applied_by=applied_by,
        excluded_phases=excluded,
    )

    def _dispatch() -> None:
        from trueppm_api.apps.projects.template_tasks import apply_template

        try:
            result = apply_template.delay(str(application.id))
            TemplateApplication.objects.filter(pk=application.pk).update(
                celery_task_id=str(result.id)
            )
        except Exception:
            # Deliberately swallowed: the row is committed and `pending`, so the
            # drain re-dispatches it within the orphan window. Raising here would
            # turn a recoverable broker blip into a user-visible 500 on a write
            # that already succeeded.
            logger.warning(
                "template.apply: dispatch failed for application %s — leaving to drain",
                application.id,
                exc_info=True,
            )

    transaction.on_commit(_dispatch)
    return application


def undo_template_application(
    application: TemplateApplication, *, undone_by: Any = None
) -> dict[str, int]:
    """Reverse one application — a single step from the user's side.

    Soft-deletes the rows this application wrote, and **only** those: the undo set
    is ``created_task_ids``, not a heuristic over the project. It emits its forward
    path's own ``tasks_restructured`` and enqueues a recalculation, both on commit — see
    the call at the end. When it could remove nothing it refuses instead, and the
    application stays undoable.

    It deliberately skips rows a person has since touched, and every row above one in
    the outline, because deleting a parent deletes its subtree (#4941). An undo that discards
    typed work in order to reverse a machine's write is the same unrecoverable
    failure ADR-0786 §4 is organized around, and the asymmetry is identical —
    leaving a row behind is disappointing, deleting a sentence somebody wrote is
    not recoverable. Whoever undoes a template five minutes after a teammate
    started filling it in must not take the teammate's work with it.

    "Has a person touched this" is ``edited_at IS NOT NULL`` (ADR-0786, merged in
    !1900). That column is stamped by ``Task.save()`` and deliberately NOT by the
    CPM ``bulk_update`` path (ADR-0091), so a recalculation between apply and undo
    does not falsely protect every row and turn undo into a no-op.
    """
    from trueppm_api.apps.access.permissions import assert_project_not_archived
    from trueppm_api.apps.projects import amend
    from trueppm_api.apps.projects.batch_ledgers import BatchOperationKind
    from trueppm_api.apps.projects.change_undone import announce_change_undone
    from trueppm_api.apps.projects.models import (
        Task,
        TemplateApplication,
        TemplateApplicationStatus,
        bulk_soft_delete_tasks,
        rows_whose_delete_spares_all_others,
    )
    from trueppm_api.apps.projects.summary_link_guard import refuse_unschedulable_set_delete
    from trueppm_api.apps.projects.task_batch_services import (
        NOTHING_LEFT_TO_DELETE,
        nothing_to_undo,
    )
    from trueppm_api.apps.projects.task_delete import announce_deletes, watch_deletes
    from trueppm_api.apps.projects.views import collect_webhooks

    # Lifecycle floor, mirroring `enqueue_template_apply` above and the two
    # `task_batch_services` undos: an undo soft-deletes rows, which is a write, and
    # an archived plan takes no writes from any caller (#3354).
    assert_project_not_archived(application.project_id)

    with transaction.atomic(), collect_webhooks():
        # Two undos of one application can both pass the view's status check. The second
        # waits here and gets the first one's answer, so nothing is announced twice.
        status, recorded = (
            TemplateApplication.objects.select_for_update()
            .values_list("status", "result_summary")
            .get(pk=application.pk)
        )
        if status == TemplateApplicationStatus.UNDONE:
            return dict((recorded or {}).get("undo") or {"deleted": 0, "kept": 0})

        ids = list(application.created_task_ids or [])
        if not ids:
            application.status = TemplateApplicationStatus.UNDONE
            application.undone_at = timezone.now()
            application.save(update_fields=["status", "undone_at"])
            return {"deleted": 0, "kept": 0}

        rows = list(Task.objects.filter(pk__in=ids, is_deleted=False))
        safe = rows_whose_delete_spares_all_others(
            row.pk for row in rows if not _has_been_touched(row)
        )
        to_delete = [row for row in rows if row.pk in safe]
        # Counted against everything the template wrote, so a row deleted since is "kept" as
        # it is in the two sibling undos, and as the project's batch list counts it.
        kept = len(ids) - len(to_delete)
        if not to_delete:
            raise nothing_to_undo(NOTHING_LEFT_TO_DELETE)
        # One set-based cascade for the whole undo set rather than a `soft_delete()` per
        # row (#2765): same edge + WBS-subtree reach, same version/cursor/tombstone
        # stamping, but O(1) queries in the number of rows. Every descendant of a row in
        # `to_delete` is itself in it, so `deleted` counts everything the cascade takes.
        # #5046: a seeded row can be the only child of a parent the template did not
        # write. Refused whole, before any write, when the recalculation could not
        # survive the removal; the application stays undoable.
        refuse_unschedulable_set_delete(application.project_id, [row.pk for row in to_delete])
        finish_before = amend.current_finish(application.project_id)
        snapshot = watch_deletes(application.project_id, to_delete)
        bulk_soft_delete_tasks(to_delete)
        deleted = len(to_delete)
        # ADR-1477 §3: undoing a template apply retracts an `add`.
        amend.retract(application.project_id, [t.pk for t in to_delete], kind="add")

        application.status = TemplateApplicationStatus.UNDONE
        application.undone_at = timezone.now()
        summary = {"deleted": deleted, "kept": kept}
        application.result_summary = {**(application.result_summary or {}), "undo": summary}
        application.save(update_fields=["status", "undone_at", "result_summary"])

        # The forward path (`template_tasks.apply_template`) emits `tasks_restructured` and
        # enqueues a recalculation; an undo removes those same rows, so it owes collaborators
        # the same event — without it the rows appear live and never disappear, and the
        # seeded dates never move back (#3415). Deferred to commit inside the helper, and
        # reached only on the success path — a broadcast scheduled on a refusal path is
        # discarded anyway, because DRF's exception handler rolls back under ATOMIC_REQUESTS.
        broadcast_tasks_restructured_and_recalc(application.project_id)
        announce_deletes(snapshot, undone_by)
        announce_change_undone(
            application,
            kind=BatchOperationKind.TEMPLATE.value,
            undone_by=undone_by,
            applied_by_id=application.applied_by_id,
            summary=summary,
            finish_before=finish_before,
        )
        return summary


def _has_been_touched(task: Any) -> bool:
    """Has a person saved this row since the template wrote it? (ADR-0786)"""
    return task.edited_at is not None
