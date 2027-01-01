"""Per-row application for ``POST /projects/{pk}/tasks/bulk/`` (#2723, ADR-0772).

The endpoint used to apply operations in request order and stop at the first
rejection. That was not the clean all-or-nothing rollback it looked like:
``_apply_bulk_operations`` **returned** the error Response rather than raising, so
the enclosing ``transaction.atomic()`` block exited *normally* and every operation
before the rejection committed — while the ``transaction.on_commit`` registrations
for CPM recalculation and the board broadcast were skipped, because the view had
already returned. A partially-applied batch therefore left a silently stale
schedule and no notification to collaborators (#2746).

This module replaces that with per-row application and a 207 response:

    {
      "applied":  [{index, id, op, outcome, task}],
      "rejected": [{index, id, code, message}],
      "skipped":  [{index, id, code, message}],
      "dependencies": {"applied": [...], "rejected": [...]}
    }

``index`` — not ``id`` — is the correlation handle (ADR-0772 §2). A row rejected
because its id is unparseable has no usable id to echo back, and a create that
omitted one has none at all.

Two structural requirements the 207 contract introduces, neither of which the sync
path needs because it aborts wholesale:

- **Per-row savepoints.** A database-level failure (an ``IntegrityError`` the
  serializer did not catch) poisons the enclosing transaction, and any subsequent
  query then raises ``TransactionManagementError``. Continuing to the next row is
  therefore impossible inside a single flat ``atomic()``: each row runs in its own
  savepoint so one row's failure rolls back only that row.
- **Create ids join the lock set.** Under the upsert branch a create id may resolve
  to an existing row, so create ids must be locked with the update/delete targets —
  otherwise the existence check and the write are a TOCTOU window and two concurrent
  batches minting the same id can interleave.
"""

from __future__ import annotations

import dataclasses
import logging
import uuid
from collections.abc import Mapping
from datetime import timedelta
from typing import TYPE_CHECKING, Any

from django.db import DatabaseError, connection, transaction
from rest_framework.exceptions import PermissionDenied
from rest_framework.exceptions import ValidationError as DRFValidationError
from rest_framework.settings import api_settings

from trueppm_api.apps.access.models import Role
from trueppm_api.apps.access.permissions import can_user_edit_task
from trueppm_api.apps.projects.models import MAX_DEPENDENCY_LAG_DAYS, TaskSource
from trueppm_api.apps.projects.refusal_codes import BulkRefusalCode
from trueppm_api.apps.projects.row_identity import (
    find_locked_row,
    is_tombstoned,
    parse_row_uuid,
)
from trueppm_api.apps.projects.task_batch_services import (
    RowBaseline,
    begin_row_edit,
    capture_row_edit,
)

if TYPE_CHECKING:
    from rest_framework.request import Request

    from trueppm_api.apps.projects.dependency_batch import DependencyBatchGraph
    from trueppm_api.apps.projects.models import Project, Task
    from trueppm_api.apps.projects.structural_operation_services import StructuralCapture

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Reject / skip vocabulary
# ---------------------------------------------------------------------------
# The codes themselves — and the notes on what each one means and whether
# retrying is worth the caller's time — live in ``refusal_codes.BulkRefusalCode``,
# which is also what the response serializer publishes as an ``enum`` into the
# OpenAPI schema (#3037). The names below are kept as module constants so the ~46
# call sites in this file read as prose rather than as attribute chains, and are
# bound to ``.value`` so what reaches ``json.dumps`` is a plain ``str`` and not an
# enum member whose repr could drift with a Django version.
#
# Add a code by adding a member there. Writing a bare string literal at a call
# site here puts a code on the wire that the schema does not publish, which is the
# exact defect #3037 was filed about.

CODE_MALFORMED_ID = BulkRefusalCode.MALFORMED_ID.value
CODE_ID_UNAVAILABLE = BulkRefusalCode.ID_UNAVAILABLE.value
CODE_NOT_FOUND = BulkRefusalCode.NOT_FOUND.value
CODE_FORBIDDEN = BulkRefusalCode.FORBIDDEN.value
CODE_INVALID = BulkRefusalCode.INVALID.value
CODE_CONFLICT = BulkRefusalCode.CONFLICT.value
CODE_CYCLIC_DEPENDENCY = BulkRefusalCode.CYCLIC_DEPENDENCY.value
CODE_CROSS_PROJECT_SLIP_BLOCKED = BulkRefusalCode.CROSS_PROJECT_SLIP_BLOCKED.value
CODE_SELF_REFERENCE = BulkRefusalCode.SELF_REFERENCE.value
CODE_UNRESOLVED_ENDPOINT = BulkRefusalCode.UNRESOLVED_ENDPOINT.value
CODE_TOMBSTONED = BulkRefusalCode.TOMBSTONED.value
CODE_MILESTONE_GATE = BulkRefusalCode.MILESTONE_GATE.value
CODE_NOTHING_TO_SHIFT = BulkRefusalCode.NOTHING_TO_SHIFT.value

#: Rejection text for a progress write with nothing to anchor the work to.
#:
#: Emitted from all three op handlers (create, update, delete-cascade), so it lives
#: here rather than being repeated — the three must stay identical, since clients
#: match on the pair (code, message) and a drifted copy reads as a different error.
MSG_PROGRESS_NEEDS_ANCHOR = (
    "Cannot record progress without a planned start date or sprint assignment."
)

#: Rejection text for a zero duration written onto a row that is not a milestone.
#:
#: Same reason as the constant above: emitted from the bulk row handler AND from
#: ``TaskViewSet._handle_task_write``, and clients match on the pair
#: (code, message), so a drifted copy reads as a different error (#3265).
MSG_ZERO_DURATION_NOT_MILESTONE = (
    "A task with zero duration is a milestone — send is_milestone=true (or "
    "delivery_mode='milestone') to make one. To record work with no estimate, use "
    "a duration of at least 1."
)

#: The key that makes a date value relative: ``{"planned_start": {"shift_days": 7}}``.
SHIFT_KEY = "shift_days"

#: Largest relative shift, in either direction. A shift is counted as a lag is, so it
#: takes a lag's bound.
MAX_SHIFT_DAYS = MAX_DEPENDENCY_LAG_DAYS

MSG_SHIFT_SHAPE = (
    "A relative date is {'shift_days': N}, where N is a whole number of calendar days "
    f"from -{MAX_SHIFT_DAYS} to {MAX_SHIFT_DAYS}, not 0."
)
MSG_SHIFT_FIELD = (
    "Only planned_start can be shifted. A task's duration does not change when its start "
    "moves, so its finish moves with it."
)
MSG_SHIFT_ON_CREATE = "A create has no stored date to shift. Send a date."

#: One resolved edge awaiting the graph guard: (row index, raw row, predecessor, successor).
_EdgeEntry = tuple[int, dict[str, Any], str, str]

#: Maximum operations in one batch.
#:
#: ADR-0772 decides that a cap is *required* and leaves the value to #2723. 500
#: matches ``sync/upload.py``'s ``DEFAULT_MAX_BATCH_ROWS``, so the two write paths
#: bound a batch identically, and it sits comfortably above the largest realistic
#: paste-many. Before this, the endpoint had no cap at all: ``operations`` was a
#: ``ListField(min_length=1)`` with no ``max_length`` and the view declared no
#: throttles, so the only real bounds were ``DATA_UPLOAD_MAX_MEMORY_SIZE`` and the
#: global per-user throttle.
TASK_BULK_MAX_OPERATIONS = 500

#: Maximum dependency edges in one batch. Separate budget from ``operations``: a
#: paste-many of N rows can legitimately carry up to N-1 edges chaining them, so
#: sharing one budget would make the edge count silently eat the row count.
TASK_BULK_MAX_DEPENDENCIES = 500

#: Maximum inline ``owners`` entries summed across an ENTIRE batch (#3643).
#:
#: ``MAX_TASK_OWNERS_PER_WRITE`` (serializers.py, #3596) caps ``owners`` at 100 per
#: ``TaskSerializer`` instance, but ``TaskBulkView`` builds one serializer per
#: operation — up to ``TASK_BULK_MAX_OPERATIONS`` of them — so the per-row cap alone
#: still lets one request compose 500 x 100 = 50,000 owner entries, each minting a
#: ``TaskActivityEvent`` and (absent the ``broadcast=False`` fix below) a post-commit
#: ``broadcast_board_event``. That is a ~34x reduction from uncapped, not a closure,
#: and the same order of magnitude the per-row cap was filed to remove.
#:
#: Bounded batch-wide rather than per row, mirroring ``TASK_BULK_MAX_DEPENDENCIES``:
#: ``dependencies`` is the other nested collection on this endpoint whose budget
#: could otherwise multiply against ``operations``, and it is capped once for the
#: whole request rather than once per edge-bearing row. 500 matches
#: ``TASK_BULK_MAX_OPERATIONS`` and ``TASK_BULK_MAX_DEPENDENCIES`` — a batch naming
#: more distinct owner assignments than it has rows, or an edge for every row, is
#: already at the outer edge of what a paste-many legitimately produces.
TASK_BULK_MAX_OWNERS = 500

#: Emitted verbatim when a batch's summed ``owners`` entries exceed the cap. Mirrors
#: ``MSG_TOO_MANY_OWNERS`` (serializers.py) but states the batch-wide framing so a
#: caller who already reads the per-row message is not confused by the difference.
MSG_TOO_MANY_OWNERS_IN_BATCH = (
    "This batch names {actual} owner entries across its operations, more than the "
    "batch-wide limit of {max_length}. Split the paste into smaller batches, or send "
    "fewer owners per row — owners are upserted, so a later write never removes an "
    "owner named by an earlier one."
)


@dataclasses.dataclass
class BulkOutcome:
    """Accumulator for one batch's per-row results."""

    applied: list[dict[str, Any]] = dataclasses.field(default_factory=list)
    rejected: list[dict[str, Any]] = dataclasses.field(default_factory=list)
    skipped: list[dict[str, Any]] = dataclasses.field(default_factory=list)
    dep_applied: list[dict[str, Any]] = dataclasses.field(default_factory=list)
    dep_rejected: list[dict[str, Any]] = dataclasses.field(default_factory=list)
    dep_deleted_ids: list[str] = dataclasses.field(default_factory=list)
    #: Ids of task rows rejected only because a slip their caller may accept carried
    #: no reason. Their ``rejected`` entry says ``invalid``, the published bulk code;
    #: placement reads this to name the cause (``slip_reason_required``) without
    #: adding a field to the bulk response.
    slip_reason_required_ids: set[str] = dataclasses.field(default_factory=set)

    #: Task ids that actually changed, in application order — the set the post-commit
    #: recalculation and the ``tasks_bulk_mutated`` broadcast are computed over. A
    #: partial 207 must never broadcast an id it rejected.
    created_ids: list[uuid.UUID] = dataclasses.field(default_factory=list)
    updated_ids: list[uuid.UUID] = dataclasses.field(default_factory=list)
    deleted_ids: list[str] = dataclasses.field(default_factory=list)
    #: Tasks a ``reparent`` op moved, and the level each one left (its parent's id, or
    #: ``""`` for the root), index for index. The batch closes the gaps once, at the end.
    moved_ids: list[uuid.UUID] = dataclasses.field(default_factory=list)
    vacated_levels: list[uuid.UUID | str | None] = dataclasses.field(default_factory=list)
    #: The one ledger row (ADR-0880) that reverses every move in the batch.
    structural_operation_id: str | None = None
    #: What the batch's deletes took out of ACTIVE sprints, for the delete receipt.
    sprint_impact: list[dict[str, Any]] = dataclasses.field(default_factory=list)
    project_start_shifted: bool = False
    #: Per edited row, what the edit replaced — the raw material of the bulk-edit undo
    #: ledger (ADR-0810, #2792). See ``task_batch_services.capture_row_edit``.
    row_edits: list[dict[str, Any]] = dataclasses.field(default_factory=list)
    #: ``(wbs_path, rejected entry)`` for each delete refused as unschedulable (#5046),
    #: so a later delete of an ancestor in the same batch can report the row it takes
    #: with it as deleted. See ``_settle_blocked_descendants``.
    blocked_deletes: list[tuple[str, dict[str, Any]]] = dataclasses.field(default_factory=list)

    def reject(self, index: int, row_id: Any, code: str, message: str) -> None:
        self.rejected.append(
            {
                "index": index,
                "id": str(row_id) if row_id else None,
                "code": code,
                "message": message,
            }
        )

    def skip(self, index: int, row_id: Any, code: str, message: str) -> None:
        self.skipped.append(
            {
                "index": index,
                "id": str(row_id) if row_id else None,
                "code": code,
                "message": message,
            }
        )

    def dep_reject(self, index: int, code: str, message: str, **extra: Any) -> None:
        """Reject one dependency-edge row.

        ``id`` is always ``null`` — dependency ids are server-assigned (ADR-0772), so
        there is never a client-resolvable id to echo back. Still required in the
        dict: ``TaskBulkProblemEntrySerializer`` (reused for both ``rejected`` and
        ``dependencies.rejected``) declares ``id`` as a required, nullable field, and
        the view returns this dict directly rather than through the serializer, so an
        omitted key reaches the client as a schema violation instead of being caught.
        """
        self.dep_rejected.append(
            {"index": index, "id": None, "code": code, "message": message, **extra}
        )

    @property
    def mutated_task_ids(self) -> list[str]:
        """Every task id this batch actually changed, once each.

        A row can be both moved and updated by one batch. Siblings a move renumbered are
        not listed; ``tasks_restructured`` covers those.
        """
        ids = [*self.created_ids, *self.updated_ids, *self.moved_ids]
        return list(dict.fromkeys([*(str(t) for t in ids), *self.deleted_ids]))

    @property
    def touched_anything(self) -> bool:
        """Whether any write committed — the condition for recalculating and broadcasting."""
        return bool(
            self.created_ids
            or self.updated_ids
            or self.deleted_ids
            or self.moved_ids
            or self.dep_applied
            or self.dep_deleted_ids
        )


@dataclasses.dataclass
class _CachedParent:
    """A placement-cache entry (#2724 perf): a parent resolved and guard-checked once."""

    task: Task
    #: 1-based WBS position the NEXT child placed under this parent should get.
    next_child_index: int
    #: Whether the parent has a child the CPM schedules (not backlog, epic or
    #: recurring), i.e. is already a summary to the engine. Until it does, every row
    #: placed under it may be its first scheduled child and is checked (#5046); once
    #: True it stays True for the batch, since a later row only adds children.
    scheduled_child: bool = False


@dataclasses.dataclass
class _PlacementCache:
    """Batch-local memo for :func:`_resolve_bulk_create_placement` (#2724).

    Without this, a paste of N children under one new phase re-queries that phase's
    sibling count on every row via ``_get_siblings`` — a query whose result set grows
    each time, so N rows cost O(N) queries scanning O(N) cumulative locked rows. Each
    distinct parent is resolved and guard-checked (milestone/depth/phase) exactly ONCE
    per batch; every later row targeting the same parent reuses the cached, already-
    validated parent and increments an in-memory counter instead. Root-level rows get
    the same treatment via a single counter, replacing N calls to
    ``_next_root_wbs_path``'s locked ``.count()`` with one.
    """

    parents: dict[str, _CachedParent] = dataclasses.field(default_factory=dict)
    #: Next root-level WBS position, or ``None`` until the first root row asks.
    next_root_index: int | None = None


@dataclasses.dataclass
class _RestructureState:
    """What a batch that moves rows has to remember between them."""

    #: A move has run, so the rows loaded at the start may be stale.
    moved: bool = False
    #: The engine is asked once about the whole batch, not per move.
    defer_graph_check: bool = False


@dataclasses.dataclass(frozen=True)
class BulkContext:
    """Per-request inputs every row in a batch shares."""

    project: Project
    request: Request
    caller_role: int
    caller: Any
    #: Live rows this batch references, row-locked, keyed by ``str(pk)``.
    #: Includes create-op ids (ADR-0772): under the upsert branch a create id may
    #: resolve to an existing row, so it must be locked with the rest or the
    #: existence check and the write are a TOCTOU window.
    locked_by_id: dict[str, Task]
    #: Ids that resolve to a task in another project (guard 2).
    foreign_ids: set[str]
    #: Provenance to stamp on rows this batch *creates* (#3038, ADR-0786). Defaults
    #: to ``TaskSource.HAND`` — a caller that declares nothing keeps today's
    #: behavior. Never applied to a recreate-as-edit (``_apply_recreate_as_edit``):
    #: that path edits a row that already exists, so its provenance was set when
    #: the row was first created and is not this write's to overwrite.
    source_kind: str = TaskSource.HAND
    #: Mutated in place across rows (#2724) — frozen only blocks reassigning the
    #: attribute itself, not mutating what it points to.
    placement_cache: _PlacementCache = dataclasses.field(default_factory=_PlacementCache)
    restructure: _RestructureState = dataclasses.field(default_factory=_RestructureState)
    #: ``{task id: {resource id: units}}`` for every row whose edit names ``owners``,
    #: read once before the batch writes. Filled by ``_load_owner_units``. A task that had
    #: no owners maps to ``{}``; a task that is not here was not read, which is not the same.
    owner_units: dict[str, dict[str, str]] = dataclasses.field(default_factory=dict)


def _row_serializer_context(ctx: BulkContext) -> dict[str, Any]:
    """Context every per-row ``TaskSerializer``/``DependencySerializer`` shares.

    ``suppress_owner_broadcast`` (#3643): this endpoint already fires one coarse
    ``tasks_bulk_mutated`` covering every id the batch touched
    (``_register_bulk_commit_hooks``), unconditionally including every row an
    ``owners`` write applies to — ``_apply_create``/``_apply_update`` add the row's
    id to ``created_ids``/``updated_ids`` regardless of whether it also carried
    ``owners``. A per-entry ``assignment_*`` broadcast from ``apply_task_owners``
    would be pure duplicate load on top of that: the client answers the coarse event
    by refetching the whole task list, which covers every such row. Always ``True`` here, not
    conditional — every caller of this helper is inside the batch transaction that
    makes the coarse event true, so there is no branch where the per-entry event
    would be the only signal reaching a client.
    """
    return {
        "request": ctx.request,
        "caller_role": ctx.caller_role,
        "suppress_owner_broadcast": True,
    }


def _first_leaf_message(node: Any) -> str:
    """The first message string under ``node``, descending lists and dicts (#3596).

    DRF nests a validation error as deep as the payload and only the **leaves** are
    message strings: a scalar field holds a list of them, a nested object holds a dict
    keyed by subfield, a list of objects holds a list with ``{}`` in the slots that
    validated, and a constraint on a *list as a whole* holds a dict keyed
    ``non_field_errors``. Taking ``str()`` of an intermediate node therefore puts a Python
    ``dict``/``ErrorDetail`` repr on the wire as the caller's error message — which is
    what the ``owners`` cap produced before this descended.

    ``non_field_errors`` wins when present: it carries the constraint that was violated,
    which is the sentence worth showing, rather than an arbitrarily-ordered sibling.
    """
    if isinstance(node, dict):
        key = (
            api_settings.NON_FIELD_ERRORS_KEY
            if api_settings.NON_FIELD_ERRORS_KEY in node
            else next((k for k, v in node.items() if v), None)
        )
        if key is not None:
            return _first_leaf_message(node[key])
        return str(node)
    if isinstance(node, list):
        # Skip the `{}` slots a list-of-objects error uses for the items that validated.
        populated = next((item for item in node if item), None)
        if populated is not None:
            return _first_leaf_message(populated)
        return str(node)
    return str(node)


def _is_missing_slip_reason(exc: DRFValidationError) -> bool:
    """Whether the row failed only for want of a slip reason its caller could give."""
    from .services import COMMITMENT_SLIP_REASON_REQUIRED

    codes = exc.get_codes()
    return isinstance(codes, dict) and codes.get("slip_reason") == [COMMITMENT_SLIP_REASON_REQUIRED]


def _first_error_message(exc: DRFValidationError) -> str:
    """Flatten a DRF validation error to one human sentence for ``rejected[].message``."""
    detail = exc.detail
    if isinstance(detail, dict):
        for field, errors in detail.items():
            return f"{field}: {_first_leaf_message(errors)}"
    if isinstance(detail, list) and detail:
        return _first_leaf_message(detail)
    return str(detail)


def _validate_or_reject(ser: Any, index: int, row_id: Any, out: BulkOutcome) -> bool:
    """Validate one row's serializer, converting a known failure to a rejection.

    Returns ``True`` when the row validated and the caller may save.

    The failures are caught separately rather than as one ``Exception`` arm
    because clients match on the pair ``(code, message)`` and each carries a
    different remediation. The structured refusals (``TaskWriteRefusal`` subclasses)
    derive from ``APIException``, not from ``DRFValidationError``, so the order of
    the arms is not load-bearing — but omitting an arm is: the refusal would escape
    the row's savepoint and refuse the whole batch with a 400 rather than rejecting
    one row.

    Safe to use on the create path even though ``MilestoneRollupLockedError`` and
    ``GuardrailBlockedError`` cannot arise there: both checks short-circuit on
    ``self.instance is None``, so those arms are dead for an unbound serializer
    rather than newly-reachable behavior.
    """
    from trueppm_api.apps.projects.serializers import (
        MSG_SPRINT_COMMITTED_DATES_LOCKED,
        GuardrailBlockedError,
        MilestoneRollupLockedError,
        PriorityRankDirectWriteError,
        ProgressAnchorError,
        SprintCommittedDatesLockedError,
        ZeroDurationNotMilestoneError,
    )

    try:
        ser.is_valid(raise_exception=True)
    except ProgressAnchorError:
        out.reject(index, row_id, CODE_INVALID, MSG_PROGRESS_NEEDS_ANCHOR)
        return False
    except ZeroDurationNotMilestoneError:
        out.reject(index, row_id, CODE_INVALID, MSG_ZERO_DURATION_NOT_MILESTONE)
        return False
    except MilestoneRollupLockedError:
        out.reject(
            index, row_id, CODE_INVALID, "This milestone's progress is rolled up from a sprint."
        )
        return False
    except SprintCommittedDatesLockedError:
        # Sprint sovereignty (#2984): ⌘A + ⌘⇧K reaches sprint-committed rows, so the
        # refusal must reject this one row, not the batch.
        out.reject(index, row_id, CODE_INVALID, MSG_SPRINT_COMMITTED_DATES_LOCKED)
        return False
    except PriorityRankDirectWriteError as exc:
        out.reject(index, row_id, CODE_INVALID, exc.message)
        return False
    except GuardrailBlockedError as exc:
        # A bulk ``sprint`` write can trip an Owner-escalated BLOCK rule exactly as a
        # PATCH can; without this arm that one row refused the whole batch (#4649).
        out.reject(index, row_id, CODE_INVALID, exc.message)
        return False
    except DRFValidationError as exc:
        out.reject(index, row_id, CODE_INVALID, _first_error_message(exc))
        return False
    return True


def _milestone_gate_applies(task: Task, data: dict[str, Any]) -> bool:
    """Whether a classification op must skip this row rather than re-type it (#2723 §4).

    ``delivery_mode`` and ``is_milestone`` are two encodings of one fact, coupled by
    ``TaskSerializer._reconcile_milestone_signals``. So a classification that sets
    ``delivery_mode`` on a milestone row would silently *un-milestone* it — quietly
    dissolving a gate that the plan's structure depends on.

    A milestone is therefore skipped, not rejected: a classification crossing a gate
    is a documented no-op, never a failure, so one milestone inside a pasted subtree
    cannot fail the rows around it.

    An **explicit** ``is_milestone`` in the same op is a deliberate act by an author
    who can see the row, so it proceeds. The gate only catches the case where the
    caller classified a range and a milestone happened to be inside it.
    """
    from trueppm_api.apps.projects.models import DeliveryMode

    if "delivery_mode" not in data or "is_milestone" in data:
        return False
    if data["delivery_mode"] == DeliveryMode.MILESTONE:
        return False
    return bool(task.is_milestone)


def _resolve_bulk_create_placement(
    index: int,
    row_id: uuid.UUID | None,
    parent_id_raw: Any,
    is_subtask: bool,
    ctx: BulkContext,
    out: BulkOutcome,
    new_task: Mapping[str, Any] | None = None,
) -> tuple[Task | None, str] | None:
    """Resolve a bulk create's WBS placement, or record its rejection and return ``None``.

    Mirrors ``TaskViewSet.perform_create`` rather than duplicating its guards, and
    caches per parent for the batch's duration (``ctx.placement_cache`` — see
    ``_PlacementCache``) so an N-child paste costs O(distinct parents), not O(N),
    in placement queries. Imported locally — ``views`` imports ``task_bulk`` at
    call time (``TaskBulkView.post``), so a module-level import here would be
    circular.
    """
    from trueppm_api.apps.projects.views import (
        _build_wbs_path,
        _next_root_wbs_path,
        _resolve_create_parent,
    )

    cache = ctx.placement_cache

    if not parent_id_raw:
        if cache.next_root_index is None:
            cache.next_root_index = int(_next_root_wbs_path(ctx.project))
        wbs_path = str(cache.next_root_index)
        cache.next_root_index += 1
        return None, wbs_path

    # Unlike `id`, `parent_id` reaches here straight from a raw, unvalidated
    # `DictField` (`data`) — a non-UUID value passed to `.get(pk=...)` raises
    # Django's core `ValidationError`, not DRF's. That type is NOT one of the
    # exceptions `apply_task_operations`'s per-row savepoint catches, so an
    # unparseable `parent_id` would 500 the WHOLE request and roll back every row
    # already applied in this batch — exactly the "one bad row" failure #2723 was
    # written to prevent. Parsed the same way `id` already is (row_identity).
    parent_id = parse_row_uuid(parent_id_raw)
    if parent_id is None:
        out.reject(index, row_id, CODE_MALFORMED_ID, "'parent_id' is not a valid UUID.")
        return None

    cache_key = str(parent_id)
    cached = cache.parents.get(cache_key)
    if cached is not None:
        # The cache skips `_resolve_create_parent`, and with it the #5046 check. A
        # parent with only backlog children is a leaf to the engine, so a later row
        # can be its first scheduled child even when an earlier one (a backlog row)
        # was not. Earlier rows of this batch are already inserted, so the read sees
        # them.
        if not cached.scheduled_child:
            cached.scheduled_child = _has_scheduled_child(ctx.project.pk, cached.task)
        if not cached.scheduled_child:
            from trueppm_api.apps.projects.summary_link_guard import recalc_transition_block

            block = recalc_transition_block(
                ctx.project.pk,
                add_child=(
                    str(cached.task.wbs_path),
                    {**(new_task or {}), "is_subtask": is_subtask},
                ),
            )
            if block is not None:
                out.reject(index, row_id, CODE_INVALID, block.detail)
                return None
        wbs_path = _build_wbs_path(str(cached.task.wbs_path), cached.next_child_index)
        cached.next_child_index += 1
        return cached.task, wbs_path

    try:
        parent, wbs_path = _resolve_create_parent(
            ctx.project, parent_id, is_subtask=is_subtask, new_task=new_task
        )
    except DRFValidationError as exc:
        out.reject(index, row_id, CODE_INVALID, _first_error_message(exc))
        return None
    next_child_index = int(wbs_path.rsplit(".", 1)[-1]) + 1
    cache.parents[cache_key] = _CachedParent(task=parent, next_child_index=next_child_index)
    return parent, wbs_path


def _note_scheduled_child(ctx: BulkContext, parent: Task, created: Task) -> None:
    """Mark ``parent``'s cache entry once a row the CPM schedules lands under it.

    Saves the per-row read in :func:`_resolve_bulk_create_placement` for the common
    paste (committed rows under one phase): only a batch whose rows so far are all
    backlog, epic or recurring keeps checking.
    """
    from trueppm_api.apps.projects.summary_link_guard import is_feed_eligible

    cached = ctx.placement_cache.parents.get(str(parent.pk))
    if cached is not None and is_feed_eligible(created.status, created.type, created.is_recurring):
        cached.scheduled_child = True


def _has_scheduled_child(project_id: Any, parent: Task) -> bool:
    """Whether ``parent`` has a live child the CPM feed admits (see ``is_feed_eligible``)."""
    from trueppm_api.apps.projects.summary_link_guard import is_feed_eligible
    from trueppm_api.apps.projects.views import _get_siblings

    return any(
        is_feed_eligible(c.status, c.type, c.is_recurring)
        for c in _get_siblings(str(project_id), str(parent.wbs_path))
    )


def _spawn_subtask_under(parent_task: Task, task: Task, ctx: BulkContext, out: BulkOutcome) -> None:
    """Record a subtask's spawn and fold the parent's mutation into the batch outcome.

    ``_record_subtask_spawn`` bumps the parent's ``server_version`` — a real mutation
    ``mutated_task_ids`` must carry, or the ``tasks_bulk_mutated`` broadcast silently
    omits it (its own docstring promises "every task id this batch actually changed").
    Skipped when the parent was itself created earlier in this same batch (already in
    ``created_ids``), so the payload never carries a duplicate id.
    """
    from trueppm_api.apps.projects.views import _record_subtask_spawn

    _record_subtask_spawn(parent_task, task, ctx.request.user)
    if parent_task.pk not in out.created_ids and parent_task.pk not in out.updated_ids:
        out.updated_ids.append(parent_task.pk)


def _apply_recreate_as_edit(
    index: int,
    row_id: uuid.UUID | None,
    existing: Task,
    data: dict[str, Any],
    ctx: BulkContext,
    out: BulkOutcome,
) -> None:
    """Apply a ``create`` whose id already exists as an in-place edit (ADR-0772 guard 4).

    The row landed in a prior batch, so this is an idempotent re-create. It is applied
    under the STRICTER *edit* bar, not the create bar. Getting that backwards is the
    trap the guard names: it would turn a client-mintable id into a privilege-escalation
    primitive, letting a Member mint the id of somebody else's task and rewrite it as a
    "create".
    """
    from trueppm_api.apps.projects.serializers import TaskSerializer
    from trueppm_api.apps.projects.services import (
        maybe_record_scope_injection,
        maybe_record_scope_removal,
    )

    if not can_user_edit_task(ctx.request, existing, method="PATCH"):
        out.reject(index, row_id, CODE_FORBIDDEN, "You may not edit this task.")
        return
    # Snapshot BEFORE the serializer save: `ser.save()` mutates the instance in
    # place, so reading `sprint_id` afterwards would compare the new value with
    # itself and the injection would never be detected.
    old_sprint_id = str(existing.sprint_id) if existing.sprint_id else None
    baseline = begin_row_edit(existing)
    ser = TaskSerializer(existing, data=data, partial=True, context=_row_serializer_context(ctx))
    if not _validate_or_reject(ser, index, row_id, out):
        return
    task = ser.save()
    # #5282: removal first — it reads sprint_pending as the old sprint's state.
    left_active = maybe_record_scope_removal(task, old_sprint_id, ctx.request.user)
    maybe_record_scope_injection(task, old_sprint_id, ctx.request.user)
    _note_row_edit(task, baseline, left_active, data, ctx, out)
    out.updated_ids.append(task.pk)
    out.applied.append({"index": index, "id": str(task.pk), "op": "create", "outcome": "updated"})
    _note_project_start_shift(task, out)


def _apply_create(index: int, op: dict[str, Any], ctx: BulkContext, out: BulkOutcome) -> None:
    """Apply one ``create`` op, honoring the four client-minted-id guards."""
    from trueppm_api.apps.projects.serializers import TaskSerializer
    from trueppm_api.apps.projects.services import maybe_record_scope_injection

    data = dict(op.get("data") or {})
    raw_id = op.get("id")
    row_id: uuid.UUID | None = None

    if raw_id is not None:
        row_id = parse_row_uuid(raw_id)
        if row_id is None:
            out.reject(index, None, CODE_MALFORMED_ID, "'id' is not a valid UUID.")
            return
        if str(row_id) in ctx.foreign_ids:
            out.reject(
                index, row_id, CODE_ID_UNAVAILABLE, "That id is not available — mint a new one."
            )
            return

    existing = ctx.locked_by_id.get(str(row_id)) if row_id is not None else None
    if is_tombstoned(existing):
        out.skip(
            index, row_id, CODE_TOMBSTONED, "That id belongs to a deleted row; not re-created."
        )
        return

    # project is injected from the URL, never read from the row body, so a batch can
    # never create into a different project.
    data.pop("project", None)
    data.pop("wbs_path", None)
    data.pop("id", None)
    if any(_is_shift(value) for value in data.values()):
        out.reject(index, row_id, CODE_INVALID, MSG_SHIFT_ON_CREATE)
        return
    # Popped here (not just on the create branch below) so a re-create-as-edit never
    # re-parents an existing row through this path — same as perform_update, which
    # never touches wbs_path on PATCH.
    parent_id_raw = data.pop("parent_id", None)
    is_subtask = str(data.pop("is_subtask", "") or "").lower() in ("true", "1")

    if existing is not None:
        _apply_recreate_as_edit(index, row_id, existing, data, ctx, out)
        return

    # Hierarchy placement (#2724). A batch's rows apply in `operations` order
    # (apply_task_operations), so a child row naming a parent created earlier IN
    # THIS SAME BATCH resolves: the parent's INSERT already committed to this
    # transaction, just not to the outer request's response yet — client-minted
    # ids (ADR-0772) make that forward reference possible without a round trip.
    placement = _resolve_bulk_create_placement(
        index,
        row_id,
        parent_id_raw,
        is_subtask,
        ctx,
        out,
        # Raw row values: the serializer validates them below. They only tell the
        # #5046 placement check whether the new row is one the CPM schedules.
        new_task={f: data[f] for f in ("status", "type") if isinstance(data.get(f), str)},
    )
    if placement is None:
        return
    parent_task, wbs_path = placement

    ser = TaskSerializer(
        data={**data, "project": str(ctx.project.pk)}, context=_row_serializer_context(ctx)
    )
    if not _validate_or_reject(ser, index, row_id, out):
        return

    # The client's UUID becomes the primary key verbatim — never remapped. It is
    # passed as an explicit save() kwarg rather than made writable on TaskSerializer,
    # which is shared by the plain REST create and the sync upload: making the field
    # writable would silently hand a caller-supplied PK to every one of them.
    #
    # source_kind rides the same mechanism (#3038): it answers "what wrote this row"
    # and TaskSource.PASTE sat declared and unwritten until this fix. Deliberately
    # NOT paired with a seeded_at stamp — this path saves through TaskSerializer /
    # Task.save(), which stamps edited_at on the very write that creates the row
    # (task_batch_services.py's module docstring), so seeded_at is meant to stay
    # null here. Setting it would pull every pasted row into
    # TaskManager.untouched_seeded()'s "Delete untouched rows (N)" sweep — a
    # different, already-decided question (ADR-0786 §2) that this fix does not
    # reopen. Do not "fix" that by adding seeded_at alongside it.
    save_kwargs: dict[str, Any] = {
        "wbs_path": wbs_path,
        "is_subtask": is_subtask,
        "source_kind": ctx.source_kind,
        # The caller gave no duration (nor a finish to derive one from), so the model
        # default is about to stand in for an estimate. Recorded here because the
        # stored `1` is indistinguishable from a chosen one afterwards (#2760).
        "duration_is_placeholder": ("duration" not in data and data.get("planned_finish") is None),
    }
    if row_id is not None:
        save_kwargs["id"] = row_id
    task = ser.save(**save_kwargs)
    if is_subtask and parent_task is not None:
        _spawn_subtask_under(parent_task, task, ctx, out)
    if parent_task is not None:
        _note_scheduled_child(ctx, parent_task, task)
    maybe_record_scope_injection(task, None, ctx.request.user)
    out.created_ids.append(task.pk)
    out.applied.append({"index": index, "id": str(task.pk), "op": "create", "outcome": "created"})
    _note_project_start_shift(task, out)


def _apply_update(index: int, op: dict[str, Any], ctx: BulkContext, out: BulkOutcome) -> None:
    """Apply one ``update`` op under the per-row edit bar.

    **Sprint sovereignty is not optional on this path.** Moving a task into an
    ACTIVE sprint is an *injection* (ADR-0102): it must write a
    ``SprintScopeChange`` and set ``sprint_pending`` so the row is visible but
    excluded from the commitment until someone accepts it. Every other write
    path routes through ``maybe_record_scope_injection`` — ``perform_create`` /
    ``perform_update`` on ``TaskViewSet``, both sync upload buckets, and
    ``_apply_create`` right above. This branch did not, so a bulk sprint write
    landed straight in the commitment and moved the burndown with nothing to
    accept or reject (#3152).
    """
    from trueppm_api.apps.projects.serializers import TaskSerializer
    from trueppm_api.apps.projects.services import (
        maybe_record_scope_injection,
        maybe_record_scope_removal,
    )

    task = _resolve_target(index, op, ctx, out)
    if task is None:
        return
    if not can_user_edit_task(ctx.request, task, method="PATCH"):
        out.reject(index, task.pk, CODE_FORBIDDEN, "You may not edit this task.")
        return

    data = dict(op.get("data") or {})
    data.pop("project", None)
    data.pop("wbs_path", None)
    data.pop("id", None)

    if _milestone_gate_applies(task, data):
        out.skip(
            index,
            task.pk,
            CODE_MILESTONE_GATE,
            "Milestone left unchanged — a classification does not re-type a gate.",
        )
        return

    if not _resolve_shift(index, task, data, out):
        return

    # Snapshot BEFORE the save, for the same reason `_apply_recreate_as_edit` does.
    old_sprint_id = str(task.sprint_id) if task.sprint_id else None
    baseline = begin_row_edit(task)

    ser = TaskSerializer(task, data=data, partial=True, context=_row_serializer_context(ctx))
    if not _validate_or_reject(ser, index, task.pk, out):
        return

    saved = ser.save()
    # Unconditional: the helper self-guards subtasks, unchanged links, rows that
    # are already pending, and non-ACTIVE targets, so there is no condition to
    # restate here that could drift from the one the other write paths use.
    left_active = maybe_record_scope_removal(saved, old_sprint_id, ctx.request.user)
    maybe_record_scope_injection(saved, old_sprint_id, ctx.request.user)
    _note_row_edit(saved, baseline, left_active, data, ctx, out)
    out.updated_ids.append(saved.pk)
    out.applied.append({"index": index, "id": str(saved.pk), "op": "update", "outcome": "updated"})
    _note_project_start_shift(saved, out)


def _note_row_edit(
    task: Task,
    baseline: RowBaseline,
    left_active_sprint: bool,
    data: dict[str, Any],
    ctx: BulkContext,
    out: BulkOutcome,
) -> None:
    """Remember what one row edit replaced, for the batch's undo ledger row.

    An owner recorded as new is one the undo removes, so a task whose earlier owners were
    not read records no owners at all. Its undo then leaves an owner behind, which can be
    put right; taking "not read" for "had none" would remove people the edit never touched.
    """
    owner_units: dict[str, str] | None = None
    if data.get("owners"):
        owner_units = ctx.owner_units.get(str(task.pk))
        if owner_units is None:
            logger.error("bulk edit of task %s: earlier owners unread, not recorded", task.pk)
    edit = capture_row_edit(
        task,
        baseline,
        left_active_sprint=left_active_sprint,
        owner_units=owner_units,
    )
    if edit is not None:
        out.row_edits.append(edit)


def _load_owner_units(operations: list[dict[str, Any]], ctx: BulkContext) -> None:
    """Read the current assignments of every row whose edit names ``owners``, once."""
    from trueppm_api.apps.resources.services import assignment_units

    rows = [
        find_locked_row(op.get("id"), ctx.locked_by_id)
        for op in operations
        if op.get("op") in ("update", "create") and (op.get("data") or {}).get("owners")
    ]
    ids = [str(row.pk) for row in rows if row is not None]
    held = assignment_units(ids)
    ctx.owner_units.update({task_id: held.get(task_id, {}) for task_id in ids})


def _is_shift(value: Any) -> bool:
    return isinstance(value, dict) and SHIFT_KEY in value


def _resolve_shift(index: int, task: Task, data: dict[str, Any], out: BulkOutcome) -> bool:
    """Turn a relative ``planned_start`` in ``data`` into the date it names (ADR-1732).

    Returns ``False`` when the row was reported and must not be written.

    The base is the row's stored value, read under this batch's row lock, so a change
    made after the client last loaded the plan is moved and not overwritten.

    N counts calendar days, as a dependency lag does. The sum is stored without moving it
    to a working day: the engine does that when it applies ``planned_start``, so the task
    starts where a lag of N would put it. Storing the moved date instead would make a
    one-day shift back from a Monday return the same Monday every time, and would stop a
    shift of -N from undoing a shift of N.

    From here on the row is an ordinary absolute write. The sprint lock, the
    commitment-slip guard, the project-start pull and the started-work rule all apply.
    """
    relative = [field for field, value in data.items() if _is_shift(value)]
    if not relative:
        return True
    if relative != ["planned_start"]:
        out.reject(index, task.pk, CODE_INVALID, MSG_SHIFT_FIELD)
        return False
    spec = data["planned_start"]
    days = spec[SHIFT_KEY]
    # ``type`` and not ``isinstance``: ``True`` is an int.
    if len(spec) != 1 or type(days) is not int or not 0 < abs(days) <= MAX_SHIFT_DAYS:
        out.reject(index, task.pk, CODE_INVALID, MSG_SHIFT_SHAPE)
        return False
    if task.planned_start is None:
        out.skip(
            index,
            task.pk,
            CODE_NOTHING_TO_SHIFT,
            "This task has no planned start, so there is nothing to shift.",
        )
        return False
    try:
        # engine-boundary-ok: calendar-day offset; the engine finds the working day
        shifted = task.planned_start + timedelta(days=days)
    except OverflowError:
        out.reject(index, task.pk, CODE_INVALID, "The shifted date is out of range.")
        return False
    data["planned_start"] = shifted.isoformat()
    return True


def _apply_reparent(index: int, op: dict[str, Any], ctx: BulkContext, out: BulkOutcome) -> None:
    """Move one row under another parent, by the single-row endpoint's own rules.

    ``views._reparent_task`` holds the permission bar and every placement guard. This
    only maps its answer onto the row report: a missing parent is ``not_found``, any
    other refused placement is ``invalid`` with the guard's own sentence.
    """
    from trueppm_api.apps.projects.views import _reparent_task, _ReparentRejected

    # Later ops must not write from an instance loaded before this move renumbered it.
    ctx.restructure.moved = True
    task = _resolve_target(index, op, ctx, out)
    if task is None:
        return
    data = op.get("data") or {}
    if set(data) != {"parent_id"}:
        out.reject(
            index,
            task.pk,
            CODE_INVALID,
            "A reparent takes exactly one field, 'parent_id': a task id, or null for the root.",
        )
        return
    parent_id = parse_row_uuid(data["parent_id"])
    if parent_id is None and data["parent_id"] is not None:
        out.reject(index, task.pk, CODE_MALFORMED_ID, "'parent_id' is not a valid UUID.")
        return

    try:
        result = _reparent_task(
            ctx.request,
            ctx.project,
            task,
            parent_id,
            batch=True,
            check_graph=not ctx.restructure.defer_graph_check,
        )
    except _ReparentRejected as rejected:
        code = CODE_NOT_FOUND if rejected.response.status_code == 404 else CODE_INVALID
        out.reject(index, task.pk, code, str(rejected.response.data["detail"]))
        return
    if result.changed:
        out.moved_ids.append(task.pk)
        out.vacated_levels.append(result.vacated)
    out.applied.append(
        {
            "index": index,
            "id": str(task.pk),
            "op": "reparent",
            "outcome": "updated" if result.changed else "unchanged",
        }
    )


def _apply_delete(index: int, op: dict[str, Any], ctx: BulkContext, out: BulkOutcome) -> None:
    """Soft-delete one row, decided by the same ``can_user_edit_task`` predicate
    ``IsProjectMemberWriteOrOwn`` enforces, so there is one rule (#2747).

    A delete that takes its parent's last child can put that parent, and the phase
    above it, back into the schedule, where a Finish-to-Finish or Start-to-Finish link
    into the phase makes every recalculation raise (#5046). That row is rejected and
    not written; the rest of the batch goes on. The check reads the database inside
    the batch's transaction, so it sees the deletes earlier ops made: of several
    children deleted together, only the one that would empty the parent is refused.
    """
    from trueppm_api.apps.projects.models import structural_parent
    from trueppm_api.apps.projects.summary_link_guard import task_delete_block

    task = _resolve_target(index, op, ctx, out)
    if task is None:
        return
    if not can_user_edit_task(ctx.request, task, method="DELETE"):
        out.reject(
            index,
            task.pk,
            CODE_FORBIDDEN,
            "Only Project Managers and task assignees may delete tasks.",
        )
        return
    # ``repairs_parent=False``: this path tombstones the row and runs no
    # ``resync_structural_parent_after_delete``, so the emptied parent keeps its
    # stored status. A parent already deleted by an earlier op resolves to None.
    block = task_delete_block(task, structural_parent(task), repairs_parent=False)
    if block is not None:
        out.reject(index, task.pk, CODE_INVALID, block.detail)
        if task.wbs_path is not None:
            out.blocked_deletes.append((str(task.wbs_path), out.rejected[-1]))
        return
    # #5282: what the delete takes out of an ACTIVE sprint, read before the cascade.
    from trueppm_api.apps.projects.services import record_scope_removals_for_delete

    impact = record_scope_removals_for_delete(task, ctx.request.user)
    task.soft_delete()
    out.sprint_impact.extend(impact)
    out.deleted_ids.append(str(task.pk))
    out.applied.append({"index": index, "id": str(task.pk), "op": "delete", "outcome": "deleted"})
    # Last, after every write of this op: nothing below can roll the savepoint back.
    _settle_blocked_descendants(task, out)


def _settle_blocked_descendants(task: Task, out: BulkOutcome) -> None:
    """Report as deleted the rows under ``task`` this batch had refused to delete alone.

    A batch that deletes a subtree can name a child before its parent. The child's own
    delete is refused when it would leave the parent a scheduled leaf (#5046), and the
    parent's delete, checked on its own terms, then cascades over the child. The child
    is gone, so its rejection would be a false report: move it to ``applied``, as it
    is reported when the parent comes first. A refused row whose ancestor is not
    deleted, or whose ancestor's delete is itself rejected, stays rejected and live.
    """
    if not out.blocked_deletes or task.wbs_path is None:
        return
    prefix = f"{task.wbs_path}."
    still_blocked: list[tuple[str, dict[str, Any]]] = []
    for path, entry in out.blocked_deletes:
        if path.startswith(prefix) and entry in out.rejected:
            out.rejected.remove(entry)
            out.deleted_ids.append(entry["id"])
            out.applied.append(
                {"index": entry["index"], "id": entry["id"], "op": "delete", "outcome": "deleted"}
            )
        else:
            still_blocked.append((path, entry))
    out.blocked_deletes = still_blocked


def _resolve_target(
    index: int, op: dict[str, Any], ctx: BulkContext, out: BulkOutcome
) -> Task | None:
    """Resolve an update/delete op's ``id`` to a live, locked row in this project.

    A missing id, an unparseable id, a foreign id and an unknown id are reported
    with distinct *codes* but none of them asserts that the row exists elsewhere —
    ``not_found`` and ``id_unavailable`` are both non-committal, matching the
    sibling ``_lock_bulk_targets`` behavior and #359.
    """
    raw_id = op.get("id")
    if raw_id is None:
        out.reject(index, None, CODE_INVALID, f"'id' is required for op='{op['op']}'.")
        return None
    row_id = parse_row_uuid(raw_id)
    if row_id is None:
        out.reject(index, None, CODE_MALFORMED_ID, "'id' is not a valid UUID.")
        return None
    task = ctx.locked_by_id.get(str(row_id))
    if task is None or task.is_deleted:
        out.reject(index, row_id, CODE_NOT_FOUND, "No such task in this project.")
        return None
    if ctx.restructure.moved:
        # A move rewrites the paths, and sometimes the parked status, of rows it was not
        # asked about. An update saved from the instance loaded before it would put the
        # old path back.
        task = _reread(task)
        ctx.locked_by_id[str(row_id)] = task
    return task


def _reread(task: Task) -> Task:
    """The row as this transaction last wrote it. The batch already holds its lock."""
    from trueppm_api.apps.projects.models import Task as TaskModel

    return TaskModel.objects.select_related("sprint", "project").get(pk=task.pk)


def _note_project_start_shift(task: Task, out: BulkOutcome) -> None:
    """#867: a row that pulled the project start earlier needs a boundary broadcast."""
    if getattr(task, "_project_start_shifted_from", None) is not None:
        out.project_start_shifted = True


_OP_HANDLERS = {
    "create": _apply_create,
    "update": _apply_update,
    "delete": _apply_delete,
    "reparent": _apply_reparent,
}


#: The deferred exclusion constraint that guards one live task per (project, wbs_path).
#:
#: Declared ``Deferrable.DEFERRED`` on ``Task.Meta`` because every WBS-rewrite path
#: (indent/outdent/reorder/group/ungroup, structural undo) renumbers a whole sibling
#: level one row at a time and necessarily passes through duplicate intermediate
#: states. See the constraint's own comment in ``models.py`` for the full reasoning.
WBS_PATH_CONSTRAINT = "unique_task_wbs_path_per_project_live"

#: The two statements :func:`_settle_wbs_path_constraint` runs.
#:
#: **Whole literals, not composed from** ``WBS_PATH_CONSTRAINT`` **above.**
#: ``SET CONSTRAINTS`` takes a constraint *name*, which is an identifier — SQL has no
#: parameter placeholder for one, so a parameterized form of these statements does not
#: exist and any composition has to be textual. Semgrep's ``formatted-sql-query`` is a
#: blocking rule and is right to be, and it follows a constant back to its f-string, so
#: moving the interpolation off the call site does not answer it. Repeating the name is
#: the honest answer: there is then no formatting anywhere to justify. The duplication
#: is pinned by ``test_the_statements_name_the_constraint_that_is_declared``.
_SET_WBS_CONSTRAINT_IMMEDIATE = 'SET CONSTRAINTS "unique_task_wbs_path_per_project_live" IMMEDIATE'
_SET_WBS_CONSTRAINT_DEFERRED = 'SET CONSTRAINTS "unique_task_wbs_path_per_project_live" DEFERRED'


def _settle_wbs_path_constraint() -> None:
    """Check the deferred wbs_path constraint now, while the caller's savepoint is open.

    Postgres evaluates a ``DEFERRED`` constraint at ``COMMIT``, **not** at
    ``RELEASE SAVEPOINT``. Without this the per-row savepoint in
    :func:`apply_task_operations` releases cleanly on a colliding row, the handler
    reports success, the 207 body is assembled with that row marked applied — and the
    violation then surfaces when ``ATOMIC_REQUESTS`` commits *after* the view has
    returned, outside DRF's ``exception_handler``. The client gets an opaque 500 in
    place of the 207 the endpoint's contract promises, and the failure names a
    constraint with no row attribution (#3070).

    Setting the constraint ``IMMEDIATE`` drains its pending events right here, so a
    violation is raised inside the savepoint and is attributable to the op that caused
    it. The mode is then restored to ``DEFERRED`` so the *next* row is free to pass
    through its own transient duplicates again — the property the constraint was
    deferred for in the first place. On the failure path the restore is not needed:
    the savepoint rollback reverts ``SET CONSTRAINTS`` along with everything else.

    Postgres-only, and a no-op elsewhere; ``SET CONSTRAINTS`` has no portable
    equivalent and no other backend is supported for this deployment.
    """
    if connection.vendor != "postgresql":
        return
    with connection.cursor() as cursor:
        cursor.execute(_SET_WBS_CONSTRAINT_IMMEDIATE)
        cursor.execute(_SET_WBS_CONSTRAINT_DEFERRED)


def _conflict_message(exc: DatabaseError) -> str:
    """Render a row-level conflict for the 207 body without leaking database text.

    A wbs_path collision arrives as Postgres's exclusion-constraint message, which
    names the constraint and repeats the raw key — neither of which means anything to
    an API client, and the row attribution the client actually needs is already
    carried by the report's ``index``. Every other ``DatabaseError`` keeps its own
    text: those are unclassified by definition, and hiding them would leave the caller
    with no signal at all.
    """
    if WBS_PATH_CONSTRAINT in str(exc):
        return (
            "Another live task in this project already holds this WBS position. "
            "Move or reorder the row and retry."
        )
    return str(exc)


def apply_task_operations(
    operations: list[dict[str, Any]], ctx: BulkContext, out: BulkOutcome
) -> None:
    """Phase 1 — apply every task op, each inside its own savepoint.

    The savepoint is what makes per-row continuation possible at all. A row that
    fails at the database level (an ``IntegrityError`` the serializer did not catch)
    poisons the enclosing transaction; without a savepoint to roll back to, the very
    next query would raise ``TransactionManagementError`` and the remaining rows
    would fail for a reason that has nothing to do with them.

    A savepoint alone is not enough for a **deferred** constraint, though: Postgres
    checks those at ``COMMIT``, so the savepoint releases cleanly and the failure lands
    after the view has returned. :func:`_settle_wbs_path_constraint` closes that gap
    for the one deferred constraint task rows can violate (#3070).

    A batch that moves rows gets one ledger row for all its moves (ADR-1732).
    """
    _load_owner_units(operations, ctx)
    capture = _begin_move_capture(operations, ctx)
    if capture is None or not _apply_moves_checked_once(operations, ctx, out):
        _apply_each_operation(operations, ctx, out)
    _declare_parents_of_created_rows(ctx, out)
    _finish_moves(capture, ctx, out)


def _apply_moves_checked_once(
    operations: list[dict[str, Any]], ctx: BulkContext, out: BulkOutcome
) -> bool:
    """Apply a batch of moves with one engine check at the end; ``False`` if it was undone.

    Asking the engine per move loads and expands the project's whole graph per move,
    which on a large plan costs more than everything else the batch does. Nearly every
    batch leaves a graph the engine takes, so ask once. When it does not, everything is
    rolled back and the caller applies the rows again with a check on each, which finds
    the one to refuse. Links in a batch are confirmed the same way
    (:func:`apply_dependency_edges`).
    """
    from trueppm_api.apps.projects.task_grouping import (
        GroupingRejected,
        assert_graph_feasible,
        capture_graph_state,
    )
    from trueppm_api.apps.projects.views import webhook_savepoint

    if sum(op.get("op") == "reparent" for op in operations) < 2:
        return False
    before = capture_graph_state(ctx.project.pk)
    trial = BulkOutcome()
    ctx.restructure.defer_graph_check = True
    try:
        with webhook_savepoint(), transaction.atomic(savepoint=True):
            _apply_each_operation(operations, ctx, trial)
            assert_graph_feasible(ctx.project.pk, before)
    except GroupingRejected:
        # The rows in memory hold what was just rolled back. ``moved`` makes every op
        # read its row again.
        ctx.restructure.moved = True
        return False
    finally:
        ctx.restructure.defer_graph_check = False
    for field in dataclasses.fields(trial):
        setattr(out, field.name, getattr(trial, field.name))
    return True


def _apply_each_operation(
    operations: list[dict[str, Any]], ctx: BulkContext, out: BulkOutcome
) -> None:
    """Run every op in its own savepoint and record what became of it."""
    from trueppm_api.apps.projects.services import (
        COMMITMENT_SLIP_CODE,
        CommitmentSlipDeferred,
        commitment_slip_conflict_body,
        record_deferred_slip,
    )
    from trueppm_api.apps.projects.views import webhook_savepoint

    for index, op in enumerate(operations):
        handler = _OP_HANDLERS.get(op.get("op", ""))
        if handler is None:
            out.reject(index, op.get("id"), CODE_INVALID, f"Unknown op '{op.get('op')}'.")
            continue
        before = _outcome_lengths(out)
        try:
            with webhook_savepoint(), transaction.atomic(savepoint=True):
                handler(index, op, ctx, out)
                if _outcome_lengths(out) == before:
                    # The handler neither applied nor reported — defensive only.
                    out.reject(index, op.get("id"), CODE_INVALID, "Operation produced no result.")
                elif op.get("op") != "delete" and len(out.applied) > before[0]:
                    # Only a row that actually wrote can have collided, and a delete
                    # only ever *frees* a path: soft-delete flips ``is_deleted``, which
                    # takes the row out of the constraint's partial condition. Skipping
                    # those two cases keeps the two extra statements off the rows that
                    # cannot need them, which matters on a large batch.
                    _settle_wbs_path_constraint()
        except CommitmentSlipDeferred as exc:
            # ADR-1485 D1: this row's date write would slip committed work and the
            # caller cannot accept it. The row's savepoint has unwound, so the
            # write is not applied; the PENDING slip row is recorded in the outer
            # batch transaction, sharing the request's one batch_id.
            _rollback_bookkeeping(out, before)
            row = record_deferred_slip(exc, ctx.request)
            body = commitment_slip_conflict_body(row)
            out.reject(index, op.get("id"), COMMITMENT_SLIP_CODE, body["detail"])
            out.rejected[-1].update(
                {k: body[k] for k in ("scope_change_id", "batch_id", "sprint_id", "sprint_name")}
            )
        except PermissionDenied as exc:
            _rollback_bookkeeping(out, before)
            out.reject(index, op.get("id"), CODE_FORBIDDEN, str(exc.detail))
        except DRFValidationError as exc:
            _rollback_bookkeeping(out, before)
            out.reject(index, op.get("id"), CODE_INVALID, _first_error_message(exc))
            if _is_missing_slip_reason(exc):
                out.slip_reason_required_ids.add(str(op.get("id")))
        except DatabaseError as exc:
            # The savepoint has rolled back, so the transaction is usable again and
            # the next row may proceed.
            _rollback_bookkeeping(out, before)
            out.reject(index, op.get("id"), CODE_CONFLICT, _conflict_message(exc))


def _begin_move_capture(
    operations: list[dict[str, Any]], ctx: BulkContext
) -> StructuralCapture | None:
    """Lock and record the levels this batch's moves can change, before any of them runs.

    One capture for the batch, because the moves are one act and one Undo reverses it
    (ADR-0810). It can bracket the whole apply loop because a batch that moves rows can
    otherwise only update them (``TaskBulkSerializer.validate_operations``), and an update
    never writes ``wbs_path``.

    The region is every parent a move leaves or enters, taken by the paths they hold now.
    Those roots hold for the whole batch: a parent's own path changes only when it is
    moved, or when a level above it is renumbered. Either way the level it was in is part
    of the region too.
    """
    from trueppm_api.apps.projects.models import Task as TaskModel
    from trueppm_api.apps.projects.structural_operation_services import StructuralCapture
    from trueppm_api.apps.projects.views import _get_parent_path, _get_siblings

    moves = [op for op in operations if op.get("op") == "reparent"]
    if not moves:
        return None
    levels: set[str] = set()
    parent_ids: set[uuid.UUID] = set()
    for op in moves:
        task = find_locked_row(op.get("id"), ctx.locked_by_id)
        if task is None or task.is_deleted or not task.wbs_path:
            continue
        levels.add(_get_parent_path(str(task.wbs_path)))
        raw_parent = (op.get("data") or {}).get("parent_id")
        parent_id = parse_row_uuid(raw_parent)
        if raw_parent is None:
            levels.add("")
        elif parent_id is not None:
            parent_ids.add(parent_id)
    levels |= {
        str(path)
        for path in TaskModel.objects.filter(
            pk__in=parent_ids, project=ctx.project, is_deleted=False
        ).values_list("wbs_path", flat=True)
        if path
    }
    # Parents before their children, the order every restructure endpoint takes (#3010).
    list(
        TaskModel.objects.select_for_update()
        .filter(project=ctx.project, wbs_path__in=sorted(levels - {""}), is_deleted=False)
        .order_by("pk")
        .values_list("pk", flat=True)
    )
    for level in sorted(levels):
        _get_siblings(str(ctx.project.pk), level, lock=True)
    return StructuralCapture.begin(ctx.project.pk, levels)


def _finish_moves(capture: StructuralCapture | None, ctx: BulkContext, out: BulkOutcome) -> None:
    """Close the gaps the batch's moves left, then write the one ledger row for them.

    Per row, each move would renumber every sibling still in the level, so moving most of
    a level of N would write about N squared rows and as many history entries.
    """
    from trueppm_api.apps.projects.models import StructuralOperationKind
    from trueppm_api.apps.projects.models import Task as TaskModel
    from trueppm_api.apps.projects.views import _get_siblings, _renumber_siblings

    if capture is None or not out.moved_ids:
        return
    project_id = str(ctx.project.pk)
    # By id, and re-read each time: closing one level's gap can move the next parent.
    for level in dict.fromkeys(out.vacated_levels):
        if level is None:
            continue
        path = (
            str(TaskModel.objects.values_list("wbs_path", flat=True).get(pk=level)) if level else ""
        )
        siblings = _get_siblings(project_id, path, lock=True)
        if siblings:
            _renumber_siblings(siblings, path)
    _settle_wbs_path_constraint()
    operation = capture.record(
        project=ctx.project,
        applied_by=ctx.request.user,
        kind=StructuralOperationKind.REPARENT,
        anchors=list(dict.fromkeys(out.moved_ids)),
    )
    out.structural_operation_id = str(operation.pk)


def _declare_parents_of_created_rows(ctx: BulkContext, out: BulkOutcome) -> None:
    """Declare every parent this batch has just given a first structural child (#3036).

    The single-row create path does this inline; the ``bulk_create`` importers do it
    through ``declare_containers_in_batch``. This endpoint reached neither — it saves
    per row through ``TaskSerializer`` — so a ``create`` naming an existing
    ``parent_id`` left that parent ``structure_role='work'`` **with children**, and the
    Board's rendering rule (ADR-0843) drew it as a card rather than a lane. That is the
    artifact epic #2946 exists to remove, on the endpoint its own headline gesture uses.

    **Derived from ``out.created_ids``, not recorded as the rows apply.** A handler runs
    inside its own savepoint and ``_rollback_bookkeeping`` truncates ``created_ids`` when
    that savepoint rolls back — so reading the list afterwards is automatically correct
    for the partial-application case, while a parent noted during ``_apply_create`` would
    survive its child's rollback and declare a container for a row that does not exist.

    **One query set for the batch, not one per row.** A 500-op batch under a single
    parent must not become 500 probes; ``declare_ancestors_of_paths`` sweeps the paths
    and locks the ancestor rows in chunks, which is the shape ``declare_containers_in_batch``
    was written to preserve. Rows created *inside* this batch that are themselves parents
    are covered too — they are ancestors of their own children's paths, and by this point
    every row is in the table.

    **A declared parent joins ``updated_ids``, or the promotion is invisible to everyone
    else.** ``tasks_bulk_mutated`` carries the batch's ids so clients refetch *those rows*
    rather than the whole board (#1009), and the parent is not any op's target — so
    leaving it out would broadcast a change set that omits the one row whose rendering
    actually changed, and a collaborator's board would keep drawing a card where there is
    now a lane. It does **not** join ``applied``: that bucket is the per-op report,
    correlated by ``index``, and this row answers to no op.
    """
    from trueppm_api.apps.projects.models import Task, declare_ancestors_of_paths

    if not out.created_ids:
        return
    paths = {
        str(path)
        for path in Task.objects.filter(
            pk__in=out.created_ids, is_subtask=False, is_deleted=False
        ).values_list("wbs_path", flat=True)
        if path
    }
    if not paths:
        return
    for parent in declare_ancestors_of_paths(ctx.project.pk, paths):
        if parent.pk not in out.created_ids and parent.pk not in out.updated_ids:
            out.updated_ids.append(parent.pk)


def _outcome_lengths(out: BulkOutcome) -> tuple[int, ...]:
    return (
        len(out.applied),
        len(out.rejected),
        len(out.skipped),
        len(out.created_ids),
        len(out.updated_ids),
        len(out.deleted_ids),
        len(out.sprint_impact),
        len(out.moved_ids),
        len(out.row_edits),
    )


def _rollback_bookkeeping(out: BulkOutcome, before: tuple[int, ...]) -> None:
    """Discard entries a handler recorded before its savepoint rolled back.

    Without this, a row whose serializer save succeeded and whose *database flush*
    then failed would stay in ``applied`` and in the broadcast id list while its
    write was rolled back — reporting a mutation that did not happen.
    """
    (
        applied,
        rejected,
        skipped,
        created,
        updated,
        deleted,
        sprint_impact,
        moved,
        row_edits,
    ) = before
    del out.applied[applied:]
    del out.rejected[rejected:]
    del out.skipped[skipped:]
    del out.created_ids[created:]
    del out.updated_ids[updated:]
    del out.deleted_ids[deleted:]
    del out.sprint_impact[sprint_impact:]
    del out.moved_ids[moved:]
    del out.vacated_levels[moved:]
    del out.row_edits[row_edits:]


class InvalidGraphInput(Exception):
    """The batch's dependency graph is malformed rather than cyclic.

    ``validate_task_graph`` can raise instead of returning a cycle path — a
    pathological summary fan-out beyond the engine's cap, or a ``children_map`` that
    is itself cyclic. That is a 400 on the batch as a whole, **not** a per-edge
    ``cyclic_dependency`` rejection: there is no identified cycle path, so there is
    no principled subset of edges to reject (ADR-0772 §4).
    """


def _cycle_edge_pairs(cycle_path: list[str]) -> set[tuple[str, str]]:
    """Consecutive ``(pred, succ)`` pairs along a reported cycle path.

    ``find_cycle`` returns the path with the first id repeated at the end
    (``["A", "B", "A"]``), so the edges on the cycle are its adjacent pairs.
    """
    return {(cycle_path[i], cycle_path[i + 1]) for i in range(len(cycle_path) - 1)}


def _resolve_edges(
    edge_rows: list[dict[str, Any]], ctx: BulkContext, out: BulkOutcome
) -> list[_EdgeEntry]:
    """Resolve and role-gate every proposed edge; return the survivors.

    Three gates, all per-edge rather than per-request, so a Member's task rows still
    apply and only their edge rows reject (ADR-0772 §3):

    1. The caller must hold Scheduler+ on ``ctx.project`` — the floor for authoring
       dependencies through this endpoint at all (dependency ops sit one role above
       this view's own ``IsProjectMemberWrite`` floor; accepting edges under the
       view's own gate would silently hand dependency authoring to Member).
    2. Both endpoints must resolve to a live task.
    3. For a SAME-project edge, the caller must ALSO hold Scheduler+ on the
       endpoints' *actual* project — which is not necessarily ``ctx.project``
       (#4011). Gate 1 only checks role on ``ctx.project``, so without this an
       Owner of a throwaway project could submit an edge between two tasks that
       both happen to live in a FOREIGN project they are not a member of: the
       existence check in gate 2 has no project filter, and nothing downstream
       re-checked the edge's real project before writing it. A cross-project
       edge is exempt from gate 3 — it is authorized (and consent-gated) by
       ``DependencySerializer._resolve_cross_project_consent``, which reads
       real request-scoped membership on both endpoint projects independently
       of ``ctx.project`` and is unaffected by this bug.

       Gate 3 rejects with the SAME code as gate 2's unresolved-endpoint case,
       rather than a distinguishing forbidden/denied code — collapsing "task
       exists, you cannot reach it" into "task does not resolve" closes the
       existence oracle a distinct code would open (an attacker could
       otherwise fish for live task ids anywhere in the install by diffing
       reject codes across projects they are not a member of).

    Both the existence check (gate 2) and the new per-project role check
    (gate 3) are batched over the whole ``edge_rows`` list — one query each —
    rather than once per row, so resolution stays O(1) queries in the batch
    size rather than O(edges).
    """
    from trueppm_api.apps.access.models import ProjectMembership
    from trueppm_api.apps.projects.models import Task

    # Pass 1 — syntactic validation only, no DB access.
    parsed: list[tuple[int, dict[str, Any], uuid.UUID, uuid.UUID]] = []
    for index, row in enumerate(edge_rows):
        if ctx.caller_role < Role.SCHEDULER:
            out.dep_reject(
                index, CODE_FORBIDDEN, "Your role cannot create dependencies on this project."
            )
            continue
        if row.get("id") is not None:
            # Client-minted ids are scoped to Task only. All four guards are written
            # about task ids and none would cover a caller-supplied Dependency.id, so
            # a supplied edge id is rejected rather than ignored.
            out.dep_reject(index, CODE_INVALID, "Dependency ids are server-assigned.")
            continue

        pred = parse_row_uuid(row.get("predecessor"))
        succ = parse_row_uuid(row.get("successor"))
        if pred is None or succ is None:
            out.dep_reject(index, CODE_MALFORMED_ID, "Edge endpoints must be task UUIDs.")
            continue
        parsed.append((index, row, pred, succ))

    if not parsed:
        return []

    # Pass 2 — resolve every referenced task's project in ONE query. Forward
    # references are legal: an edge may name a task whose create op appears
    # LATER in `operations`, because phase 1 has already materialized every
    # row by the time we get here.
    all_ids = {tid for _index, _row, pred, succ in parsed for tid in (pred, succ)}
    project_by_task: dict[uuid.UUID, uuid.UUID] = dict(
        Task.objects.filter(pk__in=all_ids, is_deleted=False).values_list("pk", "project_id")
    )

    # Pass 3 — which foreign projects a role lookup is needed for: same-project
    # edges whose (single, shared) project is not ctx.project. Skipped for an
    # edge with an unresolved endpoint (handled as gate 2 below) and for a
    # cross-project edge (gate 3 does not apply to it).
    foreign_project_ids: set[uuid.UUID] = {
        project_by_task[pred]
        for _index, _row, pred, succ in parsed
        if project_by_task.get(pred) is not None
        and project_by_task.get(pred) == project_by_task.get(succ)
        and project_by_task[pred] != ctx.project.pk
    }
    role_by_project: dict[uuid.UUID, int] = (
        dict(
            ProjectMembership.objects.filter(
                user=ctx.caller,
                project_id__in=foreign_project_ids,
                is_deleted=False,
                project__is_deleted=False,
            ).values_list("project_id", "role")
        )
        if foreign_project_ids
        else {}
    )

    survivors: list[_EdgeEntry] = []
    for index, row, pred, succ in parsed:
        pred_proj = project_by_task.get(pred)
        succ_proj = project_by_task.get(succ)
        if pred_proj is None or succ_proj is None:
            out.dep_reject(
                index, CODE_UNRESOLVED_ENDPOINT, "Edge endpoint does not resolve to a live task."
            )
            continue
        if pred_proj == succ_proj and pred_proj != ctx.project.pk:
            role = role_by_project.get(pred_proj)
            if role is None or role < Role.SCHEDULER:
                out.dep_reject(
                    index,
                    CODE_UNRESOLVED_ENDPOINT,
                    "Edge endpoint does not resolve to a live task.",
                )
                continue
        survivors.append((index, row, str(pred), str(succ)))
    return survivors


def _drop_offending_edges(
    remaining: list[_EdgeEntry],
    offending_pairs: set[tuple[str, str]],
    out: BulkOutcome,
    code: str,
    message: str,
    offending: list[str],
) -> list[_EdgeEntry] | None:
    """Reject the batch edges the guard blamed; return the survivors.

    Returns ``None`` when nothing was dropped. That is the terminating signal for
    the caller's loop: every edge the guard named is already persisted, so this
    batch offered nothing on the offending path and rejecting more of its own rows
    cannot clear the condition.
    """
    kept = [entry for entry in remaining if (entry[2], entry[3]) not in offending_pairs]
    if len(kept) == len(remaining):
        return None
    for index, _row, pred, succ in remaining:
        if (pred, succ) in offending_pairs:
            out.dep_reject(index, code, message, offending=offending)
    return kept


def _lock_linkable_endpoints(survivors: list[_EdgeEntry], ctx: BulkContext) -> dict[str, Any]:
    """Row-lock the endpoints of every link the caller may author, then name their projects.

    The locks ``DependencySerializer`` takes per link, taken together before the graph is
    read. They serialize the batch against a restructure or another link write that touches
    one of these endpoints, as ``_lock_endpoints_before_graph_check`` describes for one
    link.

    Taken in pk order, so these statements do not deadlock with one another. A batch can
    already hold locks on the tasks its operations change (``_lock_bulk_targets``), which
    this order does not cover: when two requests each wait for a row the other holds,
    PostgreSQL aborts one, and the client gets the retryable 409 ``conflict``.

    A link the serializer refuses on roles or programs (no schedule authority, no read
    access, projects in different programs) is left out. A self-link, or a link to an
    archived project, is refused after this and its endpoints are locked.
    """
    from trueppm_api.apps.access.permissions import effective_program_role, effective_project_role
    from trueppm_api.apps.projects.models import Project, Task

    ids = {task_id for _index, _row, pred, succ in survivors for task_id in (pred, succ)}
    project_of = {
        str(pk): project_id
        for pk, project_id in Task.objects.filter(pk__in=ids, is_deleted=False).values_list(
            "pk", "project_id"
        )
    }
    program_of: dict[Any, Any] = dict(
        Project.objects.filter(pk__in=set(project_of.values())).values_list("pk", "program_id")
    )

    def _may_link(pred_project: Any, succ_project: Any) -> bool:
        roles = [effective_project_role(ctx.request, p) for p in (pred_project, succ_project)]
        if not any(role is not None and role >= Role.SCHEDULER for role in roles):
            return False
        if pred_project == succ_project:
            return True
        program_id = program_of.get(pred_project)
        if program_id is None or program_id != program_of.get(succ_project):
            return False
        return None not in roles or effective_program_role(ctx.request, program_id) is not None

    linkable = {
        task_id
        for _index, _row, pred, succ in survivors
        if pred in project_of
        and succ in project_of
        and _may_link(project_of[pred], project_of[succ])
        for task_id in (pred, succ)
    }
    return {
        str(pk): project_id
        for pk, project_id in Task.objects.select_for_update()
        .filter(pk__in=linkable)
        .order_by("pk")
        .values_list("pk", "project_id")
    }


def _refuse_self_links(survivors: list[_EdgeEntry], out: BulkOutcome) -> list[_EdgeEntry]:
    """Refuse every row that links a task to itself; return the others.

    Reported task by task, in the order the tasks first appear.
    """
    by_task: dict[str, list[int]] = {}
    for index, _row, pred, succ in survivors:
        if pred == succ:
            by_task.setdefault(pred, []).append(index)
    for task_id, indexes in by_task.items():
        for index in indexes:
            out.dep_reject(
                index, CODE_SELF_REFERENCE, "A task cannot depend on itself.", offending=[task_id]
            )
    return [entry for entry in survivors if entry[2] != entry[3]]


#: Loops the batch guard looks for before it leaves the rest to each link's own check.
MAX_GUARD_PASSES = 8


def _guard_edge_graph(
    survivors: list[_EdgeEntry], ctx: BulkContext, out: BulkOutcome, graph: DependencyBatchGraph
) -> list[_EdgeEntry]:
    """Run the ADR-0259 graph guard over existing ∪ batch edges, before any write.

    The guard is absolute over what gets written, and what it refuses to write is
    exactly the edges that would close a cycle — so "one bad row out of 38 must not
    discard the other 37" stays true without weakening it. Task rows already applied
    in phase 1 are never rolled back by a cycle.

    Iterates because rejecting one cycle can leave another: each pass drops the batch
    edges lying on the reported path and re-runs. A pass that finds a cycle composed
    entirely of *already-persisted* edges terminates the loop — that is a pre-existing
    condition this batch did not introduce and cannot fix by rejecting its own rows.

    Stops after ``MAX_GUARD_PASSES`` loops. The edges left are then decided in order by
    their own validation, which refuses the one that closes a loop and keeps the earlier
    ones, as if they had been sent one at a time.
    """
    from trueppm_scheduler import InvalidScheduleInput

    from trueppm_api.apps.scheduling.graph_guard import (
        InfeasibleGraphError,
        validate_task_graph,
    )

    remaining = _refuse_self_links(survivors, out)
    if not remaining:
        return remaining

    project_graph = graph.project_graph(ctx.project.pk)
    children_map = project_graph.children_map
    # Sorted: the guard reports the first cycle it finds, which must not depend on
    # unordered DB row order (and decides which batch edges get rejected).
    persisted: list[tuple[str, str]] = sorted((p, s) for p, s, _t, _lag in project_graph.links)

    for _pass in range(MAX_GUARD_PASSES):
        if not remaining:
            break
        batch_edges = [(pred, succ) for _idx, _row, pred, succ in remaining]
        try:
            validate_task_graph(persisted + batch_edges, children_map=children_map)
        except InfeasibleGraphError as exc:
            kept = _drop_offending_edges(
                remaining,
                _cycle_edge_pairs(exc.offending),
                out,
                CODE_CYCLIC_DEPENDENCY,
                "This dependency would create a cycle.",
                exc.offending,
            )
            if kept is None:
                # Nothing of ours is on the offending path — it lies entirely in
                # already-persisted edges, so dropping more of our own rows cannot help.
                break
            remaining = kept
            continue
        except InvalidScheduleInput as exc:
            raise InvalidGraphInput(str(exc)) from exc
        return remaining
    return remaining


def apply_dependency_edges(
    edge_rows: list[dict[str, Any]], ctx: BulkContext, out: BulkOutcome
) -> set[str]:
    """Phase 2 — resolve, guard, then write the batch's dependency edges.

    Runs after phase 1 inside the SAME ``transaction.atomic()``, so a crash between
    the two cannot leave tasks without their batch's edges. Returns the set of
    project ids whose schedule the written edges invalidated — the predecessor's
    project always, plus the successor's when an accepted cross-project edge changes
    the CPM input on both sides (ADR-0120 D3).

    Skipped entirely when the batch carries no edges: the union graph is built from
    every persisted edge in the project, so its cost scales with project size rather
    than batch size, and a paste-many of 38 rows that creates no edges must not pay
    for the rare case that does.

    The project graph is loaded once, after the endpoints are locked, and shared by the
    guard and by every link's own validation (:class:`DependencyBatchGraph`). The engine
    confirms the graph the accepted links leave before any of them is kept.
    """
    from trueppm_api.apps.projects.dependency_batch import DependencyBatchGraph
    from trueppm_api.apps.projects.views import webhook_savepoint

    if not edge_rows:
        return set()

    resolved = _resolve_edges(edge_rows, ctx, out)
    if not resolved:
        return set()
    graph = DependencyBatchGraph(_lock_linkable_endpoints(resolved, ctx))
    survivors = _guard_edge_graph(resolved, ctx, out, graph)
    before = (len(out.dep_applied), len(out.dep_rejected))
    try:
        with webhook_savepoint(), transaction.atomic(savepoint=True):
            recalc_project_ids = _write_edges(survivors, ctx, out, graph)
            if not graph.confirm():
                raise _GraphNotConfirmed
    except _GraphNotConfirmed:
        # The engine has the last word: a graph it does not take is not kept, and each
        # link is then checked by the engine on its own, like a single one.
        logger.warning("Bulk links for project %s were checked one at a time.", ctx.project.pk)
        del out.dep_applied[before[0] :]
        del out.dep_rejected[before[1] :]
        recalc_project_ids = _write_edges(survivors, ctx, out, None)
    return recalc_project_ids


def delete_dependency_edges(ids: list[str], ctx: BulkContext, out: BulkOutcome) -> set[str]:
    """Delete links between two of this project's tasks; return the projects to recalculate.

    The inverse of :func:`apply_dependency_edges`, so an act that linked many tasks at once
    can be undone at once. It takes the role a single link delete takes. A link with an end
    in another project reads as ``not_found``: its delete recalculates and notifies both
    sides, which is the single endpoint's job.
    """
    from trueppm_api.apps.projects.models import Dependency

    if not ids:
        return set()
    parsed = [parse_row_uuid(raw) for raw in ids]
    live = {
        d.pk: d
        for d in Dependency.live.select_for_update(of=("self",))
        .filter(
            pk__in=[pk for pk in parsed if pk is not None],
            predecessor__project=ctx.project,
            successor__project=ctx.project,
        )
        .order_by("pk")
    }
    for index, pk in enumerate(parsed):
        if ctx.caller_role < Role.SCHEDULER:
            message = "Your role cannot delete dependencies on this project."
            out.dep_reject(index, CODE_FORBIDDEN, message)
        elif pk is None:
            out.dep_reject(index, CODE_MALFORMED_ID, "The link id is not a UUID.")
        elif (link := live.pop(pk, None)) is None:
            out.dep_reject(index, CODE_NOT_FOUND, "No such link between tasks of this project.")
        else:
            link.soft_delete()
            out.dep_deleted_ids.append(str(pk))
    return {str(ctx.project.pk)} if out.dep_deleted_ids else set()


class _GraphNotConfirmed(Exception):
    """The engine does not take the graph a batch's links were added to."""


def _write_edges(
    survivors: list[_EdgeEntry],
    ctx: BulkContext,
    out: BulkOutcome,
    graph: DependencyBatchGraph | None,
) -> set[str]:
    """Validate and save each edge in order; return the projects they reschedule.

    Args:
        survivors: The edges the batch guard let through.
        ctx: The batch being written.
        out: Receives one applied or rejected entry per edge.
        graph: The loaded graph the edges are validated against, or ``None`` to validate
            each from the database.
    """
    from trueppm_api.apps.projects.cross_project_slip import CrossProjectSlipBlocked
    from trueppm_api.apps.projects.serializers import CycleDetectedError, DependencySerializer
    from trueppm_api.apps.projects.views import webhook_savepoint

    context = {**_row_serializer_context(ctx), "dependency_batch": graph}
    recalc_project_ids: set[str] = set()
    accepted_cross_ends: set[str] = set()

    for index, row, pred, succ in survivors:
        payload = {
            "predecessor": pred,
            "successor": succ,
            "dep_type": row.get("dep_type", "FS"),
            "lag": row.get("lag", 0),
        }
        before = (len(out.dep_applied), len(out.dep_rejected))
        try:
            with webhook_savepoint(), transaction.atomic(savepoint=True):
                ser = DependencySerializer(data=payload, context=context)
                ser.is_valid(raise_exception=True)
                # Writing through the serializer rather than Dependency.objects is not
                # a style preference: it carries the ADR-0120 D2 consent gate, the
                # cross-program rejection, the merged-program cycle check and the span
                # guard. A direct write re-implements four controls.
                consent = getattr(ser, "_consent", None)
                instance = ser.save(**consent) if consent else ser.save()
                pred_pid = str(instance.predecessor.project_id)
                succ_pid = str(instance.successor.project_id)
                recalc_project_ids.add(pred_pid)
                if pred_pid != succ_pid and not instance.pending_acceptance:
                    recalc_project_ids.add(succ_pid)
                    accepted_cross_ends |= {pred_pid, succ_pid}
                out.dep_applied.append(
                    {
                        "index": index,
                        "id": str(instance.pk),
                        "predecessor": pred,
                        "successor": succ,
                        "pending_acceptance": instance.pending_acceptance,
                    }
                )
            # Only once the savepoint is released: a link the database refused is not
            # in the graph the next one is checked against.
            if graph is not None:
                graph.record(instance)
        except PermissionDenied as exc:
            del out.dep_applied[before[0] :]
            out.dep_reject(index, CODE_FORBIDDEN, str(exc.detail))
        except CycleDetectedError as exc:
            # The union-graph guard above sees only edges whose predecessor is in this
            # project; a cross-project edge is cycle-checked over the whole program
            # (ADR-0120 D1), so a cycle through another project's edge first surfaces
            # here, from ``DependencySerializer.validate``. It is a plain Exception, not
            # a DRF error, so without this clause it escapes as a 500 and rolls the
            # whole batch back (#4626). Raised before any write, so the savepoint holds
            # nothing to undo. ``exc.cycle`` already blanks nodes the caller cannot read
            # (#4588); ``offending`` is built from it so this rejection leaks no
            # task id the direct endpoint would not.
            del out.dep_applied[before[0] :]
            out.dep_reject(
                index,
                CODE_CYCLIC_DEPENDENCY,
                "This dependency would create a cycle.",
                offending=[node["id"] for node in exc.cycle],
            )
        except CrossProjectSlipBlocked as exc:
            # An ``APIException`` that is not a ``ValidationError``: without this clause one
            # blocked link would refuse the whole batch instead of its own row.
            del out.dep_applied[before[0] :]
            out.dep_reject(index, CODE_CROSS_PROJECT_SLIP_BLOCKED, exc.detail["detail"])
        except DRFValidationError as exc:
            del out.dep_applied[before[0] :]
            out.dep_reject(index, CODE_INVALID, _first_error_message(exc))
        except DatabaseError as exc:
            del out.dep_applied[before[0] :]
            out.dep_reject(index, CODE_CONFLICT, str(exc))

    if accepted_cross_ends:
        # The link's own ends are enqueued by the caller; this adds the program members
        # that are neither, as the direct dependency endpoints do. Without it two draft
        # ends escalate the program but neither can start the merged pass, and a
        # committed member keeps its old float.
        from trueppm_api.apps.projects.program_schedule import enqueue_after_cross_edge_change
        from trueppm_api.apps.scheduling.services import collect_recalculates

        with collect_recalculates():
            enqueue_after_cross_edge_change(
                accepted_cross_ends, was_accepted=False, queued=recalc_project_ids
            )

    return recalc_project_ids
