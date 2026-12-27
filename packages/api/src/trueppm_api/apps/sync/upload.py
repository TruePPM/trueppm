"""Apply logic for the mobile sync upload (push) endpoint (ADR-0082, #667).

Kept in its own module to keep ``views.py`` focused on the SyncBatch
idempotency/atomicity orchestration. The single public entry point is
:func:`apply_task_changes`, called from ``ProjectSyncView.post`` inside the
batch's ``transaction.atomic`` block.

Conflict resolution mirrors the REST ``perform_update`` field-level guard
(ADR-0217, #1718): a row whose base is stale is checked against the fields a
concurrent writer changed. The base is the row's own ``base_version`` key (its
``server_version``) when it sends one, else the batch's ``last_pulled_at``
checkpoint, which is a project ``sync_seq`` value and is translated to this row's
``server_version`` through the history row current at that checkpoint (ADR-1549,
#2499) — never compared to ``server_version`` directly. A disjoint edit still
applies (field-level merge); an overlapping one is reported as a per-row conflict
entry and **skipped** — it does not bump ``server_version`` and does not
broadcast. This closes the lost-update hole where routing a stale edit through
``/sync/`` bypassed the REST 409 that a stale ``PATCH`` would have hit. A row
that omits any base version keeps plain last-writer-wins.

Apply reuses ``TaskSerializer`` — the same serializer the REST PATCH path uses —
so mobile writes inherit identical validation and business rules (progress-anchor
gate, milestone invariant, sprint cross-project IDOR check, auto-promote on
past planned_start). This is deliberate: the upload path must never be able to
do something a member could not do via ``PATCH /tasks/{id}/``.

Per-row edit/delete permission likewise calls ``can_user_edit_task`` (the ADR-0133
source of truth) directly rather than re-implementing the role matrix, so the
upload path can never drift from REST — it previously omitted the Product Owner
facet, silently rolling back a PO's whole offline batch the moment one groomed
EPIC/STORY row was touched (#1771). Edits pass ``method="PATCH"`` and deletes
``method="DELETE"`` so the PO-may-groom-but-not-delete asymmetry is preserved.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from django.conf import settings
from django.db import transaction
from rest_framework import status
from rest_framework.exceptions import APIException, PermissionDenied, ValidationError

from trueppm_api.apps.access.permissions import can_user_author_plan, can_user_edit_task
from trueppm_api.apps.projects.models import (
    Task,
    resync_structural_parent_after_delete,
    structural_parent,
)
from trueppm_api.apps.projects.services import soft_delete_task_with_cross_fanout
from trueppm_api.apps.projects.summary_link_guard import task_delete_block

if TYPE_CHECKING:
    from rest_framework.request import Request

    from trueppm_api.apps.projects.models import Project

# v1 writable surface (ADR-0082 §B): mobile may push only the ``tasks``
# collection. Any other key is rejected with 400 rather than silently dropped.
WRITABLE_COLLECTIONS = frozenset({"tasks"})

# Fields the apply layer controls itself — stripped from every incoming row so a
# client cannot reparent a task to another project or forge identity/version.
# (CPM-output and sync-bookkeeping fields are already read-only on TaskSerializer
# and dropped on input automatically.)
#
# ``wbs_path`` is now **also** read-only on TaskSerializer (ADR-0743, #2585), so
# apply — which reuses that serializer — would drop it regardless. It is retained
# here as defense-in-depth, the additive pattern ADR-0184 established: the
# declaration is authoritative, this strip is a second expression of it.
#
# Do NOT extend this set with ``is_subtask`` or ``parent_governance_inherited``.
# They are read-only on TaskSerializer too, which covers the REST path and this one
# from a single declaration. Re-stating the rule here is exactly how enforcement
# drifted apart before: the strip set had ``wbs_path`` while the serializer did not,
# so sync was guarded and PATCH was not.
_STRIPPED_ROW_KEYS = frozenset({"id", "project", "wbs_path"})

# Default cap on total rows (created + updated + deleted) in one upload batch.
# The whole batch applies inside a single transaction; an unbounded batch would
# hold that transaction (and per-task row locks) open arbitrarily long. The
# per-user request throttle limits frequency, not payload size — this limits
# size. Overridable via settings.TRUEPPM_SYNC_BATCH_MAX_ROWS.
DEFAULT_MAX_BATCH_ROWS = 500

# Default cap on inline ``owners`` entries summed across an ENTIRE upload batch
# (#3643). Same shape as ``TaskBulkView``: ``MAX_TASK_OWNERS_PER_WRITE``
# (serializers.py, #3596) bounds a single row's ``owners`` list at 100, but this
# module reuses ``TaskSerializer`` per row across up to ``DEFAULT_MAX_BATCH_ROWS``
# created/updated rows, so the per-row cap alone still lets one push compose
# 500 x 100 = 50,000 owner entries, each minting a ``TaskActivityEvent`` and (this
# path does not suppress it — see ``TaskSerializer._owners_broadcast_enabled``) a
# post-commit ``broadcast_board_event``. Bounded batch-wide, checked up front
# alongside the row cap, for the same reason: cheaper to reject before the write
# transaction opens than mid-batch. Overridable via
# settings.TRUEPPM_SYNC_BATCH_MAX_OWNERS.
DEFAULT_MAX_BATCH_OWNERS = 500


class SyncIdCollision(APIException):
    """A client-generated id in the ``created`` bucket already exists in another project.

    Raised when the upserted row's id resolves to a task the caller's URL-scoped
    project does not own. This is an IDOR guard (#887): without it the upsert
    would treat the foreign row as an idempotent re-create and apply the caller's
    content using their role on the *URL* project, not the project that actually
    owns the row. A 409 forces the offline client to regenerate the id and retry,
    rather than silently mutating a task in a project it cannot see.
    """

    status_code = status.HTTP_409_CONFLICT
    default_detail = (
        "A task with this client-generated id already exists in another project. "
        "Regenerate the id and re-upload."
    )
    default_code = "sync_id_collision"


@dataclass
class BatchApplyResult:
    """Outcome of applying one upload batch — drives the response + broadcasts."""

    created: list[dict[str, Any]] = field(default_factory=list)
    updated: list[dict[str, Any]] = field(default_factory=list)
    deleted: list[dict[str, Any]] = field(default_factory=list)
    # Rows rejected by the field-level conflict guard (#1718): each entry carries the
    # REST-parity 409 body (conflict_fields / server_value / client_value /
    # server_version) plus the row ``id``. A conflicting row is NOT applied — it is
    # absent from created/updated and never bumps server_version or broadcasts.
    conflicts: list[dict[str, Any]] = field(default_factory=list)
    # (event_type, task_id) pairs to broadcast on_commit, mirroring single-row writes.
    events: list[tuple[str, str]] = field(default_factory=list)
    # Highest delta cursor (``sync_seq``) touched — the checkpoint the client
    # adopts as its next ``since``, so it must be on the *cursor* scale, not the
    # per-row ``server_version`` scale (ADR-0686). Handing back a row's save count
    # here would give the client a `since` from an unrelated number line.
    max_version: int = 0

    @property
    def changed(self) -> bool:
        return bool(self.created or self.updated or self.deleted)

    def bump(self, version: int) -> None:
        """Advance the batch's high-water delta cursor."""
        self.max_version = max(self.max_version, version)


def _content(row: dict[str, Any]) -> dict[str, Any]:
    """Strip server-controlled keys from an incoming row."""
    return {k: v for k, v in row.items() if k not in _STRIPPED_ROW_KEYS}


def _row_base_version(row: dict[str, Any]) -> int | None:
    """The ``server_version`` the client last saw for this row, if it sent one.

    Reads a row-level ``base_version`` key (mirroring the REST ``base_version`` body
    key that :func:`~trueppm_api.apps.sync.conflict.parse_base_version` reads).
    ``None`` (absent or unparseable) means the row did not name its own base, and
    the caller falls back to the batch checkpoint — which is a project ``sync_seq``
    value, never a ``server_version``, so it is passed separately rather than
    returned from here (ADR-1549, #2499: returning it here as if it were this row's
    counter is what made the guard inert).

    Note the row's own ``server_version`` field is deliberately NOT used as the base:
    it is a read-only, server-owned field (stripped on input) and clients have long
    sent arbitrary values there as an opaque marker — repurposing it as a conflict
    base would silently change their semantics.
    """
    raw = row.get("base_version")
    if raw is None or isinstance(raw, bool):
        return None
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return None
    return value if value >= 0 else None


@dataclass(frozen=True)
class _ApplyContext:
    """Read-only inputs shared by the per-bucket apply helpers.

    Bundling them keeps each helper's signature small — the alternative is
    threading the request, project, serializer context, the batched existing-row
    index, and the batch conflict base through three parallel loops.

    ``serializer_context`` is the DRF context (``request`` / ``caller_role`` /
    ``project``) every ``TaskSerializer`` in the batch shares. ``existing_by_id``
    is the project-scoped bulk fetch keyed by ``str(pk)``. ``last_pulled_at`` is
    the batch's checkpoint (a project ``sync_seq`` value), the conflict base for a
    row that sends no ``base_version`` of its own (ADR-1549).
    """

    request: Request
    project: Project
    serializer_context: dict[str, Any]
    existing_by_id: dict[str, Task]
    last_pulled_at: int | None


def _validate_and_extract_tasks(changes: dict[str, Any]) -> dict[str, Any]:
    """Validate the upload envelope and return its ``tasks`` delta.

    Enforces the v1 writable surface (only ``tasks`` — ADR-0082 §B) and the
    per-batch row cap up front, so a malformed or oversized envelope is rejected
    before the write transaction touches any row.

    Raises:
        ValidationError: malformed envelope, an unsupported collection key, or a
            batch exceeding the row cap.
    """
    if not isinstance(changes, dict):
        raise ValidationError({"changes": "Must be an object."})
    unsupported = set(changes) - WRITABLE_COLLECTIONS
    if unsupported:
        raise ValidationError(
            {
                "changes": f"Unsupported collection(s): {', '.join(sorted(unsupported))}. "
                f"Only {', '.join(sorted(WRITABLE_COLLECTIONS))} may be uploaded."
            }
        )

    tasks = changes.get("tasks", {})
    if not isinstance(tasks, dict):
        raise ValidationError({"changes.tasks": "Must be an object."})

    # Bound the batch so one request cannot hold a long transaction open.
    max_rows = getattr(settings, "TRUEPPM_SYNC_BATCH_MAX_ROWS", DEFAULT_MAX_BATCH_ROWS)
    row_count = sum(
        len(tasks.get(bucket, []) or []) for bucket in ("created", "updated", "deleted")
    )
    if row_count > max_rows:
        raise ValidationError(
            {"changes": f"Batch too large: {row_count} rows exceeds the limit of {max_rows}."}
        )

    # Batch-wide ``owners`` budget (#3643) — see ``DEFAULT_MAX_BATCH_OWNERS``. Only
    # ``created``/``updated`` rows can carry inline ``owners``; ``deleted`` is a bare
    # id list. A non-list ``owners`` counts as zero here and is left for
    # ``TaskSerializer``'s own field validation to reject with the proper message,
    # same as the row itself failing to be a dict.
    max_owners = getattr(settings, "TRUEPPM_SYNC_BATCH_MAX_OWNERS", DEFAULT_MAX_BATCH_OWNERS)
    total_owners = sum(
        len(owners)
        for bucket in ("created", "updated")
        for row in (tasks.get(bucket, []) or [])
        if isinstance(row, dict) and isinstance(owners := row.get("owners"), list)
    )
    if total_owners > max_owners:
        raise ValidationError(
            {
                "changes": (
                    f"Batch names {total_owners} owner entries across its rows, more "
                    f"than the limit of {max_owners}. Split the push into smaller "
                    "batches, or send fewer owners per row."
                )
            }
        )
    return tasks


def _fetch_existing_tasks(tasks: dict[str, Any], project: Project) -> dict[str, Task]:
    """Bulk-fetch every project-scoped row the batch references in one query.

    So each bucket loop is a dict lookup, not a per-row SELECT (#809): a 500-row
    batch previously issued up to 500 ``Task.objects.filter(...).first()``
    round-trips. Keyed by ``str(pk)`` because ``in_bulk()``'s UUID keys won't
    match the string ids in the JSON payload.

    SECURITY (#887): this lookup is scoped to ``project``. The created-bucket
    upsert treats a hit as an idempotent re-create and applies content after a
    role check on the *URL-scoped* project; if the lookup were unscoped a client
    could land a created row whose id collides with a task in a different project
    and mutate it using their role here, not their (possibly absent) role there —
    a cross-project IDOR. Scoping the fetch means a foreign id simply isn't in the
    returned map; the created loop then probes project-unscoped *only* to
    distinguish a genuine cross-project collision (→ 409, regenerate) from a fresh
    id (→ create). The updated and deleted loops re-apply their project +
    is_deleted predicate in Python as a backstop.
    """
    from trueppm_api.apps.projects.row_identity import fetch_project_scoped_tasks

    batch_ids = {
        str(rid)
        for bucket in ("created", "updated")
        for row in (tasks.get(bucket, []) or [])
        if (rid := row.get("id"))
    } | {str(del_id) for del_id in (tasks.get("deleted", []) or []) if del_id}
    # Shared with TaskBulkView so the two client-minted-id write paths cannot drift
    # (ADR-0772 §Security; ADR-0743 §4 is the standing rule).
    return fetch_project_scoped_tasks(batch_ids, project)


def _cross_project_created_ids(
    tasks: dict[str, Any], existing_by_id: dict[str, Task], project: Project
) -> set[str]:
    """Created ids that resolve to a task in *another* project (#887 IDOR guard).

    Such an id must be a 409 rather than a silent foreign-row mutation. Only ids
    absent from the project-scoped fetch can be foreign, so probe just those — the
    common (all-local) batch issues no extra query.
    """
    from trueppm_api.apps.projects.row_identity import foreign_task_ids

    created_ids = {str(rid) for row in (tasks.get("created", []) or []) if (rid := row.get("id"))}
    # Shared with TaskBulkView — see _fetch_existing_tasks. The two paths differ only
    # in how they REPORT a hit: sync aborts the request with a 409, the batch endpoint
    # rejects the single row with a non-asserting ``id_unavailable``.
    return foreign_task_ids(created_ids, existing_by_id, project)


def _apply_created_row(
    row: dict[str, Any],
    ctx: _ApplyContext,
    cross_project_ids: set[str],
    result: BatchApplyResult,
) -> None:
    """Upsert one ``created``-bucket row by its client-generated id.

    A fresh id creates; an id already present in the project is an idempotent
    re-create applied as an in-place edit (with the stricter edit permission and
    the same field-level conflict guard as the updated bucket).
    """
    from trueppm_api.apps.projects.serializers import TaskSerializer
    from trueppm_api.apps.projects.services import (
        maybe_record_scope_injection,
        maybe_record_scope_removal,
    )
    from trueppm_api.apps.sync.conflict import evaluate_row_conflict

    row_id = row.get("id")
    if not row_id:
        raise ValidationError({"tasks.created": "Each created row requires an 'id'."})
    if str(row_id) in cross_project_ids:
        raise SyncIdCollision()
    existing = ctx.existing_by_id.get(str(row_id))
    if existing is not None and existing.is_deleted:
        # A client re-pushing a created row whose id matches a tombstone —
        # skip, mirroring the updated/deleted loops (#1730). ``is_deleted`` is
        # non-writable so this could never resurrect the row anyway; without
        # the guard the re-create branch below would run a full serializer save
        # on the dead row, bump server_version, and emit a spurious
        # task_updated. The next pull reconciles the client via the tombstone.
        return
    if existing is not None:
        # Idempotent re-create (the row already landed in a prior batch) —
        # apply as an update, but enforce the stricter edit permission.
        if not can_user_edit_task(ctx.request, existing, method="PATCH"):
            raise PermissionDenied("You may not edit this task.")
        old_sprint_id = str(existing.sprint_id) if existing.sprint_id else None
        # We already know this row exists (it came from the batched
        # existing_by_id fetch), so tell VersionedModel.save() to skip its
        # per-row exists() probe. DRF's serializer.save() can't forward a
        # save() kwarg, so the known state is carried on the instance (#1527).
        existing._sync_known_exists = True  # type: ignore[attr-defined]
        ser = TaskSerializer(
            existing, data=_content(row), partial=True, context=ctx.serializer_context
        )
        ser.is_valid(raise_exception=True)
        # An idempotent re-create is an in-place edit, so it can lose a concurrent
        # update just like the updated bucket — guard it identically (#1718).
        conflict, _concurrent = evaluate_row_conflict(
            ser, _row_base_version(row), checkpoint=ctx.last_pulled_at
        )
        if conflict is not None:
            result.conflicts.append({"id": str(existing.pk), **conflict})
            return
        task = _save_or_defer_slip(ser, existing.pk, ctx, result)
        if task is None:
            return
        if task is _NOOP_ROW:
            # A byte-identical re-push (the retry of a lost response) changes nothing
            # (#4935): report the row applied at its unchanged version, announce
            # nothing and leave the cursor alone.
            result.created.append(
                {"id": str(existing.pk), "server_version": existing.server_version}
            )
            return
        # #5282: removal first — it reads sprint_pending as the old sprint's state.
        maybe_record_scope_removal(task, old_sprint_id, ctx.request.user)
        maybe_record_scope_injection(task, old_sprint_id, ctx.request.user)
        result.events.append(("task_updated", str(task.pk)))
    else:
        # New row. The endpoint's role >= MEMBER floor is NOT the create bar: REST
        # create carries IsProjectPlanAuthor alongside IsProjectMemberWrite (#3034,
        # ADR-0773), which refuses the Scheduler band (and any Enterprise role in the
        # 2xx band). Admitting it here would commit a row the caller can never edit or
        # delete (the can_user_edit_task refusal on the other two buckets). The same
        # predicate REST uses is called so custom roles get an identical answer, and
        # the PermissionDenied rolls the whole batch back (all-or-nothing). project is
        # injected from the URL (not the client row, which is stripped) so a push can
        # never create into a different project.
        if not can_user_author_plan(ctx.request, ctx.project):
            raise PermissionDenied("Your role on this project cannot author the plan.")
        data = _content(row)
        data["project"] = ctx.project.pk
        ser = TaskSerializer(data=data, context=ctx.serializer_context)
        ser.is_valid(raise_exception=True)
        task = ser.save(id=row_id)
        # A task created directly into an ACTIVE sprint via sync (old link =
        # None) still enters pending-acceptance, not the commitment.
        maybe_record_scope_injection(task, None, ctx.request.user)
        result.events.append(("task_created", str(task.pk)))
    result.created.append({"id": str(task.pk), "server_version": task.server_version})
    result.bump(task.sync_seq)


def _apply_updated_row(row: dict[str, Any], ctx: _ApplyContext, result: BatchApplyResult) -> None:
    """Apply one ``updated``-bucket row, honoring the field-level conflict guard."""
    from trueppm_api.apps.projects.serializers import TaskSerializer
    from trueppm_api.apps.projects.services import (
        maybe_record_scope_injection,
        maybe_record_scope_removal,
    )
    from trueppm_api.apps.sync.conflict import evaluate_row_conflict

    row_id = row.get("id")
    if not row_id:
        raise ValidationError({"tasks.updated": "Each updated row requires an 'id'."})
    target = ctx.existing_by_id.get(str(row_id))
    if target is None or target.project_id != ctx.project.pk or target.is_deleted:
        # Unknown, cross-project, or already-tombstoned row — skip; the next
        # pull reconciles it via the tombstone. Not an error: a benign
        # offline/online race. (Predicate mirrors the original
        # filter(pk=row_id, project=project, is_deleted=False).)
        return
    if not can_user_edit_task(ctx.request, target, method="PATCH"):
        raise PermissionDenied("You may not edit this task.")
    # ADR-0102 §4: capture the prior sprint link so a task linked to an ACTIVE
    # sprint via sync enters pending-acceptance, same as the REST PATCH path —
    # otherwise an offline edit could land work straight into the commitment.
    old_sprint_id = str(target.sprint_id) if target.sprint_id else None
    # ``target`` came from the batched existing_by_id fetch — the row exists, so
    # skip VersionedModel.save()'s per-row exists() probe (#1527). Carried on the
    # instance because DRF's serializer.save() can't forward a save() kwarg.
    target._sync_known_exists = True  # type: ignore[attr-defined]
    ser = TaskSerializer(target, data=_content(row), partial=True, context=ctx.serializer_context)
    ser.is_valid(raise_exception=True)
    # Field-level lost-update guard (#1718): if this stale edit overlaps a field a
    # concurrent writer changed since the client's base version, skip it and report
    # a per-row conflict rather than silently clobbering — mirrors the REST 409.
    # Skipping before save() means no server_version bump and no broadcast for it.
    # No batch N+1: evaluate_row_conflict short-circuits (no query) unless the row
    # has actually moved past the client's base (its sync_seq past the batch
    # checkpoint, or its server_version past an explicit per-row base), so the
    # anchor + bounded history reads run only for the typically-tiny contended
    # subset, not per row.
    conflict, concurrent = evaluate_row_conflict(
        ser, _row_base_version(row), checkpoint=ctx.last_pulled_at
    )
    if conflict is not None:
        result.conflicts.append({"id": str(target.pk), **conflict})
        return
    saved = _save_or_defer_slip(ser, target.pk, ctx, result)
    if saved is None:
        return
    if saved is _NOOP_ROW:
        # Every stored column already equals the upload (#4935): nothing was written,
        # so no version moved, no event is announced and the cursor stays put. The
        # client's base_version is simply the row's current one.
        result.updated.append({"id": str(target.pk), "server_version": target.server_version})
        return
    maybe_record_scope_removal(saved, old_sprint_id, ctx.request.user)
    maybe_record_scope_injection(saved, old_sprint_id, ctx.request.user)
    entry: dict[str, Any] = {"id": str(saved.pk), "server_version": saved.server_version}
    if concurrent:
        # A disjoint merge: name what the other writer changed so the client
        # reconciles its cache — the batch twin of X-Merged-Concurrent-Fields.
        entry["concurrent_fields"] = concurrent
    result.updated.append(entry)
    result.events.append(("task_updated", str(saved.pk)))
    result.bump(saved.sync_seq)


#: Sentinel ``_save_or_defer_slip`` returns for a row whose upload changed nothing.
_NOOP_ROW: Any = object()


def _save_or_defer_slip(ser: Any, row_id: Any, ctx: _ApplyContext, result: BatchApplyResult) -> Any:
    """Save one task row, or report it as a commitment-slip conflict (ADR-1485 D1).

    A row whose date write would slip committed work past its ACTIVE sprint's end,
    pushed by someone who cannot accept that, is NOT applied: the savepoint unwinds,
    a PENDING slip row is recorded, and the row comes back in ``conflicts`` with
    ``code: commitment_slip_requires_acceptance`` so the client keeps its local
    edit pending rather than treating it as synced. Returns the saved task, or
    ``None`` when the row was deferred.

    A status or type change the schedule recalculation could not survive (#5046) is
    reported the same way, with ``code: unschedulable_change``: it is not applied, and
    the rest of the batch still commits. Unlike a malformed row it cannot be fixed by
    retrying — another task's link decides it — so rolling the whole upload back would
    strand every other offline edit behind it.
    """
    from trueppm_api.apps.projects.services import (
        CommitmentSlipDeferred,
        commitment_slip_conflict_body,
        record_deferred_slip,
    )
    from trueppm_api.apps.projects.summary_link_guard import (
        UNSCHEDULABLE_CHANGE_CODE,
        UnschedulableTaskChange,
    )
    from trueppm_api.apps.projects.views import save_task_unless_noop

    try:
        with transaction.atomic():
            saved, _changed, noop = save_task_unless_noop(ser)
            if noop:
                return _NOOP_ROW
            return saved
    except CommitmentSlipDeferred as exc:
        row = record_deferred_slip(exc, ctx.request)
        result.conflicts.append({"id": str(row_id), **commitment_slip_conflict_body(row)})
        return None
    except UnschedulableTaskChange as exc:
        result.conflicts.append(
            {
                "id": str(row_id),
                "code": UNSCHEDULABLE_CHANGE_CODE,
                "detail": exc.message,
                "fields": [exc.field],
            }
        )
        return None


def _apply_deleted_row(del_id: Any, ctx: _ApplyContext, result: BatchApplyResult) -> None:
    """Soft-delete one ``deleted``-bucket row; unknown/cross-project ids are idempotent."""
    target = ctx.existing_by_id.get(str(del_id))
    if target is None or target.project_id != ctx.project.pk or target.is_deleted:
        return  # unknown, cross-project, or already gone — idempotent
    if not can_user_edit_task(ctx.request, target, method="DELETE"):
        raise PermissionDenied("You may not delete this task.")
    parent = structural_parent(target)
    # A delete the recalculation could not survive (#5046) is reported for this row and
    # the rest of the batch commits, as for an updated row.
    block = task_delete_block(target, parent)
    if block is not None:
        result.conflicts.append(
            {"id": str(target.pk), "code": block.code, "detail": block.detail, "fields": []}
        )
        return
    # #5282: what the delete takes out of an ACTIVE sprint, read before the cascade.
    from trueppm_api.apps.projects.services import record_scope_removals_for_delete

    record_scope_removals_for_delete(target, ctx.request.user)
    # bumps server_version, sets deleted_version, cascades; also recalcs/notifies the far
    # side of any cascaded cross-project edge (#4592)
    soft_delete_task_with_cross_fanout(target)
    result.deleted.append({"id": str(target.pk), "server_version": target.server_version})
    result.events.append(("task_deleted", str(target.pk)))
    result.bump(target.sync_seq)
    # Mirror the REST DELETE path's post-delete repair (#2950) so this path does
    # not reach the #4371 lost-update class: without it, an accidental
    # container that just lost its last child keeps its rolled-up duration and
    # the next CPM write-back finds what looks like a still-has-children row
    # and never fixes it (#4463). Resyncing per deleted row — rather than once
    # per unique parent after the whole bucket — is still correct when a batch
    # deletes several siblings under the same container: each call re-derives
    # the parent's container-ness from the current DB state, so an
    # intermediate no-op call (parent still has a live sibling) costs nothing
    # and the call that removes the last live child is the one that fires.
    resynced_parent = resync_structural_parent_after_delete(parent)
    if resynced_parent is not None:
        # Replace the batch's pre-fetch snapshot of this row with the resynced
        # instance. Without this, a parent ALSO named in the same batch's own
        # `deleted` bucket (deleting a container and its last live child
        # together) would be soft-deleted off the STALE snapshot taken before
        # this resync ran — `soft_delete()`'s `save()` carries no explicit
        # `update_fields`, so `VersionedModel.save()` writes every column off
        # that stale instance and silently re-clobbers the correction this very
        # request just made. The row is then tombstoned with the wrong duration
        # forever, invisible until someone restores it (#1113).
        ctx.existing_by_id[str(resynced_parent.pk)] = resynced_parent
        # Report it the same way a created/updated row is reported: fold the
        # parent into the coalesced WS broadcast (connected web peers get a
        # prompt refetch rather than waiting on the deferred CPM recalc's own
        # broadcast) and extend the batch's delta cursor to cover it — a no-op
        # today since `coalesce_sync_seq()` stamps every row touched in this
        # apply with the SAME project-wide value the deleted row already bumped
        # to (sequence.py: "a batch is either wholly before or wholly after any
        # client checkpoint"), but `bump()` is a max() so this stays correct if
        # that ever changes. The row's actual *content* still reaches an
        # offline client only through the next regular delta pull — like any
        # other row, sync_seq is what makes it match `sync_seq__gt=since` there.
        result.events.append(("task_updated", str(resynced_parent.pk)))
        result.bump(resynced_parent.sync_seq)


def apply_task_changes(
    *,
    project: Project,
    request: Request,
    role: int,
    changes: dict[str, Any],
    last_pulled_at: int | None = None,
) -> BatchApplyResult:
    """Apply a WatermelonDB-shaped delta for the ``tasks`` collection.

    Processing order is created → updated → deleted so an update or delete that
    references a row created earlier in the same batch resolves. Any row that
    fails its RBAC check raises ``PermissionDenied``, which rolls the whole batch
    back (all-or-nothing) — a batch carrying a forbidden op is rejected entirely.

    A stale edit whose fields overlap a concurrent writer's is NOT an error: it is
    collected in ``result.conflicts`` and skipped (mirroring the REST 409 rather
    than aborting the batch), so the client reconciles just that row while the rest
    commit. ``last_pulled_at`` is the batch's ``sync_seq`` checkpoint from its last pull and
    is the default conflict base, resolved per row through history (ADR-1549); a row
    may override it with its own ``base_version`` (a ``server_version``).

    Raises:
        ValidationError: malformed envelope or an unsupported collection key.
        PermissionDenied: a row the caller may not write.
        TaskWriteRefusal: a row ``TaskSerializer`` refuses with a structured body
            (progress anchor, milestone rollup lock, zero-duration non-milestone,
            BLOCK guardrail). An ``APIException`` (400), so the exception handler
            renders the same body REST returns; like every refusal above it rolls
            the whole batch back and is not recorded against the batch id.
    """
    tasks = _validate_and_extract_tasks(changes)

    ctx = _ApplyContext(
        request=request,
        project=project,
        # suppress_owner_broadcast (#3643): ``ProjectSyncView._apply_and_record``
        # (sync/views.py) coalesces every row this batch touches into ONE
        # ``tasks_bulk_mutated`` broadcast per upload — added for #809, where
        # emitting one ``async_to_sync(group_send)`` per row (up to
        # ``TRUEPPM_SYNC_BATCH_MAX_ROWS``) overflowed the channel-layer inbox
        # under a reconnect storm. That coarse event is built from
        # ``applied.events``, which already carries every row an inline
        # ``owners`` write applies to (``_apply_created_row``/
        # ``_apply_updated_row`` append to ``result.events`` on the same
        # successful save that also applies ``owners``) — so a per-entry
        # ``assignment_*`` broadcast on top of it would be exactly the
        # duplicate load ``TaskBulkView`` suppresses this for. Safe under the
        # all-or-nothing shape too: this function runs inside one
        # ``transaction.atomic()`` with no per-row savepoints, so any row
        # failure rolls back the whole batch before the coarse broadcast is
        # ever registered — there is no partial-commit case to under-cover.
        serializer_context={
            "request": request,
            "caller_role": role,
            "project": project,
            "suppress_owner_broadcast": True,
            # ADR-1485 D1: an offline push cannot answer a reason prompt, so an
            # authority holder's reason-less slip is deferred per row (a PENDING
            # row and a conflict) instead of a ValidationError that 400s the
            # whole upload on every retry.
            "commitment_slip_defer_without_reason": True,
        },
        existing_by_id=_fetch_existing_tasks(tasks, project),
        last_pulled_at=last_pulled_at,
    )
    result = BatchApplyResult()

    # --- created (upsert by client-generated id) ------------------------------
    cross_project_ids = _cross_project_created_ids(tasks, ctx.existing_by_id, project)
    for row in tasks.get("created", []) or []:
        _apply_created_row(row, ctx, cross_project_ids, result)

    # --- updated --------------------------------------------------------------
    for row in tasks.get("updated", []) or []:
        _apply_updated_row(row, ctx, result)

    # --- deleted --------------------------------------------------------------
    from trueppm_api.apps.projects.task_delete import build_receipt, snapshot_before_delete
    from trueppm_api.apps.projects.views import (
        _announce_deleted_tasks,
        task_deletes_have_webhooks,
    )

    deleted_ids = [str(del_id) for del_id in tasks.get("deleted", []) or []]
    # An offline delete is a delete to a webhook consumer too. The sync response has no
    # receipt, so one is built only when somebody listens. Read before the first row
    # goes, and once for the batch, so a child deleted with its parent is counted on it.
    going = [
        target
        for target in map(ctx.existing_by_id.get, deleted_ids)
        if target is not None and target.project_id == project.pk and not target.is_deleted
    ]
    snapshot = (
        snapshot_before_delete(project.pk, going)
        if going and task_deletes_have_webhooks(str(project.pk))
        else None
    )
    for del_id in deleted_ids:
        _apply_deleted_row(del_id, ctx, result)
    receipt = build_receipt(snapshot, [], request.user)
    if receipt is not None:
        _announce_deleted_tasks(receipt, str(project.pk))

    # ADR-1477 §2: an offline add or delete on a committed plan is an amendment
    # like any other, or sync is a bypass of the changeset (threat model, "Sync
    # bypass"). One act per kind per upload, recorded in this same transaction.
    # An idempotent re-create is an in-place edit (`task_updated`), not an add.
    from trueppm_api.apps.projects import amend

    for kind, event in (("add", "task_created"), ("delete", "task_deleted")):
        amend.record_ids(
            project,
            kind,
            [tid for ev, tid in result.events if ev == event],
            surface="sync",
            actor=request.user,
        )

    return result
