"""DRF serializers for the projects app."""

from __future__ import annotations

import contextlib
import os
import re
import uuid
from collections.abc import Mapping
from datetime import date, timedelta
from decimal import Decimal
from typing import TYPE_CHECKING, Any, cast

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError as DjangoValidationError
from django.db import models, transaction
from django.utils import timezone
from drf_spectacular.utils import extend_schema_field, extend_schema_serializer, inline_serializer
from rest_framework import serializers, status
from rest_framework.exceptions import APIException, NotFound
from trueppm_scheduler import InvalidScheduleInput, find_cycle

from trueppm_api.apps.projects.task_classification_defaults import ROLLUP_BASIS_CHOICES
from trueppm_api.apps.scheduling.graph_guard import (
    TypedEdge,
    validate_expansion_with_edge,
)
from trueppm_api.apps.scheduling.headline_forecast import (
    HeadlineForecastKind,
    HeadlineForecastReason,
)
from trueppm_api.apps.scheduling.provenance_serializers import AnswerProvenanceSerializer

if TYPE_CHECKING:
    from rest_framework.views import APIView

    from trueppm_api.apps.projects.dependency_batch import DependencyBatchGraph
    from trueppm_api.apps.workspace.models import Workspace

from trueppm_api.apps.access.models import (
    ProjectMembership,
    Role,
    program_role_label,
    project_role_label,
)
from trueppm_api.apps.access.permissions import recheck_lifecycle_gate
from trueppm_api.apps.access.serializers import EmailVisibilityMixin
from trueppm_api.apps.projects.actual_date_rules import (
    ActualDateViolation,
    check_actual_date_bound,
    check_actual_date_order,
    check_actual_finish_signoff,
)
from trueppm_api.apps.projects.attachment_policy import (
    SYSTEM_ATTACHMENT_DENYLIST,
    SYSTEM_DEFAULT_ATTACHMENT_TYPES,
)
from trueppm_api.apps.projects.health_band import (
    BAND_BASIS_CHOICES,
    HEALTH_BAND_CHOICES,
    HEALTH_BAND_SOURCE_CHOICES,
    PROGRAM_HEALTH_REASON_CHOICES,
    health_derivation_schema,
    health_report_changes,
)
from trueppm_api.apps.projects.methodology_advisory import METHODOLOGY_ADVISORY_NOTE
from trueppm_api.apps.projects.metric_provenance import (
    BURN_COMBINED_DEFINED,
    BURN_DEFINED,
    BURN_STATUS_REASON_CHOICES,
    METRIC_DEFINITIONS,
    OVERVIEW_DEFINED,
    SPRINT_BURNDOWN_DEFINED,
    SPRINT_CAPACITY_DEFINED,
    UTILIZATION_DEFINED,
    definitions_field,
    definitions_field_by_field,
)
from trueppm_api.apps.projects.milestone_confidence import (
    MilestoneForecastReason,
    MilestoneForecastStaleReason,
    MilestoneForecastStatus,
    milestone_confidence,
)
from trueppm_api.apps.projects.models import (
    _VALID_DUE_WINDOWS,
    _VALID_EVM_MODES,
    _VALID_PRIORITY_BANDS,
    _VALID_SORT_KEYS,
    API_READ_TOKEN_MAX_EXPIRY_DAYS,
    API_TOKEN_SCOPES,
    CPM_OUTPUT_HELP,
    GOVERNANCE_CLASS_HELP,
    MCP_READ_TOKEN_MAX_EXPIRY_DAYS,
    PROJECT_CUSTOM_FIELD_MAX,
    RESERVED_SCRUM_CEREMONY_NAMES,
    SCOPE_API_FULL,
    SCOPE_API_READ,
    SCOPE_LEGACY_FULL,
    SCOPE_MCP_READ,
    SCOPE_WEBHOOKS_MANAGE,
    AcceptanceCriterion,
    AgentTaskState,
    ApiTokenAuditEntry,
    BacklogItem,
    BacklogItemStatus,
    Baseline,
    BaselineTask,
    BoardColumnConfig,
    BoardSavedView,
    Calendar,
    CalendarException,
    CalendarRole,
    CeremonyCadenceType,
    CeremonyTemplate,
    CommentAcknowledgement,
    CommentReaction,
    CrossProjectSlipConflict,
    CustomFieldType,
    DeliveryMode,
    Dependency,
    DorState,
    DurationChangePercentPolicy,
    DurationChangeSource,
    EstimateAuthority,
    EstimateStatus,
    EstimationMode,
    ExecutorKind,
    ExportJobStatus,
    ForecastBasis,
    ForecastConfidence,
    ForecastSnapshot,
    GovernanceClass,
    InboundTaskLink,
    Label,
    PhaseGateConfig,
    Program,
    ProgramExportJob,
    ProgramImportJob,
    Project,
    ProjectApiToken,
    ProjectCustomField,
    ProjectExportJob,
    ProjectLifecycle,
    PulseResponse,
    RelationType,
    RetroActionItem,
    RetroBoardItem,
    RetroVisibility,
    Risk,
    RiskComment,
    ScopeChangeKind,
    ScopeChangeStatus,
    ScopeDecisionAuthority,
    Sprint,
    SprintBurnSnapshot,
    SprintRetro,
    SprintState,
    SprintTaskDisposition,
    StatusUpdateRag,
    Task,
    TaskAttachment,
    TaskComment,
    TaskDurationChangeEvent,
    TaskNote,
    TaskRecurrenceRule,
    TaskRelation,
    TaskSource,
    TaskStatus,
    format_qualified_ref,
    format_qualified_task_ref,
    format_risk_short_id_display,
    format_short_id_display,
    has_full_scope,
    methodology_stamp,
    refuse_oversized_span,
    three_point_estimates_ordered,
    validate_project_span,
)
from trueppm_api.apps.projects.program_access import program_of
from trueppm_api.apps.projects.row_identity import parse_row_uuid
from trueppm_api.apps.projects.row_locks import lock_and_reload, lock_project_for_write
from trueppm_api.apps.projects.schema_migrations import (
    BOARD_VIEW_V4_DEFAULTS,
    SURFACE_BOARD_SAVED_VIEW,
    migrate_payload,
)
from trueppm_api.apps.projects.settings_provenance import (
    SettingSource,
    SettingSourceField,
)
from trueppm_api.apps.projects.sprint_cadence import (
    DEFAULT_SPRINT_LENGTH_DAYS,
    MAX_CAPACITY_POINTS,
    MAX_FIRST_INDEX,
    MAX_GENERATED_SPRINTS,
    MAX_SPRINT_LENGTH_DAYS,
    MAX_SPRINT_SPAN_DAYS,
    MIN_SPRINT_LENGTH_DAYS,
    NAME_TOKEN,
    render_sprint_name,
)
from trueppm_api.apps.projects.task_bulk import (
    MSG_PROGRESS_NEEDS_ANCHOR,
    MSG_TOO_MANY_OWNERS_IN_BATCH,
    MSG_ZERO_DURATION_NOT_MILESTONE,
    TASK_BULK_MAX_DEPENDENCIES,
    TASK_BULK_MAX_OPERATIONS,
    TASK_BULK_MAX_OWNERS,
)
from trueppm_api.apps.resources.capacity import (
    CapacityProfile,
    CapacitySource,
    EffectiveCapacity,
    capacity_periods_field,
    max_units_source_field,
    project_user_capacities,
    resolve_capacity,
)
from trueppm_api.apps.resources.models import (
    TASK_ASSIGNMENT_ORDER,
    Resource,
    ResourceKind,
    TaskResource,
)
from trueppm_api.apps.resources.services import (
    MAX_ASSIGNMENT_UNITS,
    MIN_ASSIGNMENT_UNITS,
    apply_task_owners,
    rostered_resource_ids,
    task_is_summary,
)
from trueppm_api.apps.scheduling.services import project_today, project_todays, workspace_clock
from trueppm_api.core.image_metadata import ImageFormatError, clean_uploaded_image
from trueppm_api.core.schema_fields import (
    DECIMAL_STRING_SCHEMA,
    ArbitraryValueMapField,
    DecimalStringField,
)

User = get_user_model()

# Sentinel for the milestone-rollup batch attach (#999). Distinguishes a milestone
# whose batched rollup is legitimately ``None`` (no targeting sprints) from one that
# was never batched (single retrieve / sync) and must compute its rollup on read.
_ROLLUP_UNSET: Any = object()

# Field-level validation message for endpoints/type fields that are immutable
# after the row is created (e.g. task-relation source/target/relation_type).
_IMMUTABLE_AFTER_CREATE = "cannot be changed after creation."
_UNKNOWN_TIMEZONE_MSG = "Unknown IANA timezone."
_CREATE_ONLY_FIELD_MSG = "This field is only accepted when creating a project."


_UNSET: Any = object()


def _context_today(context: dict[str, Any], project_id: Any, project: Any = None) -> date:
    """``project_today`` resolved once per project per response, cached on the context."""
    cache = context.setdefault("_project_todays", {})
    if project_id not in cache:
        if project is None:
            cache.update(project_todays([project_id]))
            cache.setdefault(project_id, project_today(None))
        elif project.timezone:
            cache[project_id] = project_today(project)
        else:
            # Many projects with no zone of their own share one workspace read.
            if "_workspace_clock" not in context:
                context["_workspace_clock"] = workspace_clock()
            cache[project_id] = project_today(project, workspace=context["_workspace_clock"])
    return cast("date", cache[project_id])


class CommitProjectResultSerializer(serializers.Serializer[dict[str, Any]]):
    """What committing a plan returns (#2963)."""

    baseline_id = serializers.CharField(help_text="The baseline captured by this commit.")
    baseline_name = serializers.CharField(help_text="Always `Baseline v1` for the first commit.")
    task_count = serializers.IntegerField(help_text="Rows captured into the baseline.")
    assigned_resource_count = serializers.IntegerField(
        help_text=(
            "How many people have a resource assignment in the plan being committed. "
            "Counted from TaskResource, never Task.assignee — a bare assignee carries "
            "only an estimated load and may not reach the person at all. This is the audience the "
            "commit concerns, so a client can say who it affects; it is NOT a count of "
            "notifications sent. Committing sends none."
        )
    )


class SyncConflictSerializer(serializers.Serializer[dict[str, Any]]):
    """The lost-update ``409`` of a task ``PUT``/``PATCH`` (``code`` = ``sync_conflict``).

    Sent when another writer changed a field this request also touches and the
    edits cannot be merged field by field. ``server_value`` is drawn from the
    requester's own representation, so a field the caller cannot read is never
    exposed. Distinct from :class:`StructureRoleConflictSerializer`, which is a
    refusal on the tree's state rather than on a concurrent edit.
    """

    code = serializers.CharField(help_text="Always `sync_conflict`.")
    detail = serializers.CharField(help_text="Human-readable explanation of the conflict.")
    conflict_fields = serializers.ListField(
        child=serializers.CharField(), help_text="The fields both writers changed."
    )
    server_value = ArbitraryValueMapField(
        help_text="Current server value for each conflicting field, as the caller may read it."
    )
    client_value = ArbitraryValueMapField(
        help_text="The value this request submitted for each conflicting field."
    )
    server_version = serializers.IntegerField(
        help_text="The row's current version; re-send the edit against it after reloading."
    )
    ambiguous = serializers.BooleanField(
        required=False,
        help_text="Present and true when the changes could not be safely merged at all.",
    )


class StructureRoleConflictSerializer(serializers.Serializer[dict[str, Any]]):
    """The ``409`` body of a task ``PUT``/``PATCH``: two shapes, told apart by ``code``.

    Both ``structure_role_contradicted`` (#2976) and
    ``commitment_slip_requires_acceptance`` (ADR-1485 D1, the body
    ``commitment_slip_conflict_body`` builds) carry ``detail``, ``code`` and
    ``structure_role``, so those are required; the slip fields are present only on
    the second. The same slip body is a ``conflicts.tasks[]`` entry on the sync
    upload (plus the row ``id``); the bulk route carries its id fields on the
    ``rejected[]`` entry.

    One flat serializer rather than a ``oneOf``, and it keeps its published name, so
    the published fields are never reported as removed by the schema-breaking gate.
    The lost-update ``409`` (:class:`SyncConflictSerializer`) is a third body on the
    same status, declared beside this one.

    Declared as a real serializer rather than ``OpenApiTypes.OBJECT`` so the shape
    is visible in ``openapi.json``. #2942 records what OBJECT costs: the whole
    response becomes invisible to anyone diffing the schema, which is the only
    early-warning mechanism an integrator has.

    **Every field is a string, and that is a contract, not an accident.** DRF
    wraps every value in an exception detail as an ``ErrorDetail`` (a ``str``
    subclass), so a boolean here would reach a client as ``"True"``. Declaring
    the types explicitly is what stops the next person adding a boolean field to
    this body and shipping that trap.
    """

    detail = serializers.CharField(
        help_text="Human-readable explanation of the conflict.",
    )
    code = serializers.CharField(
        help_text=("`structure_role_contradicted` or `commitment_slip_requires_acceptance`."),
    )
    structure_role = serializers.CharField(
        help_text=(
            "The role the tree actually implies for this task: `container` or `work`. "
            "Always `container` on `structure_role_contradicted`, so the caller can "
            "correct the declaration without a second round trip."
        ),
    )
    scope_change_id = serializers.UUIDField(
        required=False, help_text="Commitment slip only: the PENDING slip row."
    )
    batch_id = serializers.UUIDField(
        required=False,
        allow_null=True,
        help_text="Commitment slip only: shared by every slip this request recorded.",
    )
    sprint_id = serializers.UUIDField(
        required=False, help_text="Commitment slip only: the ACTIVE sprint."
    )
    sprint_name = serializers.CharField(
        required=False, help_text="Commitment slip only: that sprint's name."
    )
    proposed_start = serializers.DateField(
        required=False,
        allow_null=True,
        help_text="Commitment slip only: the start date held, not applied.",
    )
    proposed_finish = serializers.DateField(
        required=False,
        allow_null=True,
        help_text="Commitment slip only: the finish date held, not applied.",
    )
    sprint_finish_date = serializers.DateField(
        required=False, help_text="Commitment slip only: the sprint's end date."
    )
    current_start = serializers.DateField(
        required=False,
        allow_null=True,
        help_text="Commitment slip only: the task's planned start, unchanged by this request.",
    )
    current_finish = serializers.DateField(
        required=False,
        allow_null=True,
        help_text="Commitment slip only: the task's finish, unchanged by this request.",
    )


class CommitmentSlipStaleSerializer(serializers.Serializer[dict[str, Any]]):
    """The ``409`` body of a slip accept refused because the slip no longer applies."""

    code = serializers.CharField(help_text="Always `commitment_slip_stale`.")
    detail = serializers.CharField()
    scope_change_id = serializers.UUIDField()


class StructureRoleConflict(APIException):
    """A declared ``structure_role`` the tree already contradicts (#2950).

    ``409``, not ``400``. The request is well-formed and the value is valid — it
    is the *current state of the tree* that makes it impossible, and that state
    can change without the client doing anything wrong. A ``400`` would tell an
    integrator to fix their payload; the payload is fine.

    The body carries the derived fact so the caller can act on it without a
    second round trip, which is what makes the refusal recoverable rather than
    merely correct.
    """

    status_code = 409
    default_code = "structure_role_contradicted"


LEAD_EMAIL_HELP_TEXT = (
    "The lead's email address, or null. Returned only to the lead themself, to a workspace "
    "Admin, and to an Admin of the project or program that names them lead; null for "
    "everyone else."
)


@extend_schema_serializer(component_name="UserSummary")
class _UserSummarySerializer(serializers.ModelSerializer):  # type: ignore[type-arg]
    """Compact user summary: id, username and, where permitted, email."""

    # Module-private (leading underscore) by convention, mirroring ``access.serializers``.
    # ``email`` is null unless the parent Project/Program serializer fills it through
    # ``EmailVisibilityMixin`` (#5222): a nested serializer cannot know which container
    # it sits in, so it fails closed on its own and the parent opts in.
    email = serializers.SerializerMethodField(help_text=LEAD_EMAIL_HELP_TEXT)

    def get_email(self, obj: Any) -> str | None:
        return None

    class Meta:
        model = User
        fields = ["id", "username", "email"]


def _fill_lead_email(
    serializer: EmailVisibilityMixin, data: dict[str, Any], instance: Project | Program
) -> None:
    """Put the lead's email into ``lead_detail`` for callers the #1727 roster rule allows.

    ``lead_detail`` used to hand every reader, a Viewer included, the lead's address
    (#5222) while the membership roster beside it already withheld it. Subclasses that
    drop ``lead_detail`` from their field list skip this at no cost.
    """
    detail = data.get("lead_detail")
    lead = instance.lead
    if detail and lead is not None and serializer._may_see_email_of(lead.pk, instance):
        detail["email"] = lead.email


class CalendarExceptionSerializer(serializers.ModelSerializer[CalendarException]):
    """Read/write serializer for a calendar exception (holiday or non-working span).

    The parent calendar is bound from the URL by the viewset, never from the
    request body, so a client cannot reassign an exception to another calendar.
    Exceptions ride their calendar as an aggregate root for sync (ADR-0194).
    """

    class Meta:
        model = CalendarException
        fields = ["id", "exc_start", "exc_end", "description"]
        read_only_fields = ["id"]

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # exc_end == exc_start is a valid single-day exception; only a strictly
        # earlier end is nonsensical. On PATCH, fall back to the stored value for
        # whichever bound the request omits.
        exc_start = attrs.get("exc_start", getattr(self.instance, "exc_start", None))
        exc_end = attrs.get("exc_end", getattr(self.instance, "exc_end", None))
        if exc_start and exc_end and exc_end < exc_start:
            raise serializers.ValidationError({"exc_end": "exc_end must be on or after exc_start."})
        return attrs


class CalendarSerializer(serializers.ModelSerializer[Calendar]):
    """Read/write serializer for project calendars.

    Nests exceptions as read-only — exceptions are managed through the
    /calendars/{pk}/exceptions/ sub-resource, not via this serializer.
    """

    exceptions = CalendarExceptionSerializer(many=True, read_only=True)

    class Meta:
        model = Calendar
        fields = [
            "id",
            "server_version",
            "name",
            "working_days",
            "hours_per_day",
            "timezone",
            "exceptions",
        ]
        read_only_fields = ["id", "server_version"]

    def validate_timezone(self, value: str) -> str:
        """Reject a non-IANA zone; there is no blank "inherit" sentinel on a calendar.

        This closes the last ``timezone`` write path without a validator (the other
        five — ``TaskRecurrenceRule``, ``UserProfile``, digest, ``Workspace``,
        ``Project`` — already reject at the write). Nothing downstream can raise on
        a bad calendar zone: the CPM engine treats ``Calendar.timezone`` as
        reserved-but-inert and the seed replayer falls back to UTC on a parse error,
        so an unparseable value saved here is echoed back on every read as if it
        meant something, with no signal at either end.

        Blank is rejected rather than treated as "inherit": unlike ``Project``, a
        calendar sits under nothing to inherit from — its default is ``"UTC"`` and
        every reader would silently substitute UTC for ``""``, so accepting blank
        would store a value that reads back as one thing and behaves as another.

        Same form as the siblings: ``ZoneInfo(value)`` in a try/except, not
        ``available_timezones()`` membership, so exactly the OS-tzdata strings a
        client's ``Intl….timeZone`` emits are accepted. ``OSError`` is in the caught
        set because ``ZoneInfo`` resolves the key against the filesystem and a key
        past the platform name limit surfaces as ``ENAMETOOLONG`` rather than a
        ``ZoneInfoNotFoundError``; the model's ``max_length`` keeps that unreachable
        today, and the catch keeps it a 400 if that ever changes.
        """
        from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

        stripped = (value or "").strip()
        try:
            ZoneInfo(stripped)
        except (ZoneInfoNotFoundError, ValueError, OSError) as exc:
            raise serializers.ValidationError(_UNKNOWN_TIMEZONE_MSG) from exc
        return stripped


class EffectiveCalendarSerializer(serializers.ModelSerializer[Calendar]):
    """Compact read-only view of a resolved effective calendar (ADR-0441, #1987).

    A lean representation of the base calendar a program/project actually schedules
    against once inheritance is resolved (project ?? program ?? workspace) — enough
    for a client or integration to know the working-day pattern and which calendar to
    fetch for full holiday detail, without inlining every ``CalendarException`` on every
    row of a project list. ``holiday_count`` reads the prefetched ``exceptions`` (callers
    that surface this on a list must prefetch ``calendar__exceptions`` /
    ``program__calendar__exceptions`` and the workspace calendar's exceptions).
    """

    holiday_count = serializers.SerializerMethodField()

    class Meta:
        model = Calendar
        fields = ["id", "name", "working_days", "hours_per_day", "timezone", "holiday_count"]
        # Output-only by construction (no create/update call site); declared so the
        # writable-timezone invariant test does not read this as a write path.
        read_only_fields = fields

    def get_holiday_count(self, obj: Calendar) -> int:
        # Read the prefetched "exceptions" cache (callers prefetch
        # calendar__exceptions / program__calendar__exceptions) rather than issuing a
        # COUNT per row. len() on the prefetch is deliberate here; .count() would
        # defeat the prefetch with a per-row query — the exact N+1 perf-check flagged.
        # nosemgrep: len-all-count
        return len(obj.exceptions.all())


class SchedulingCalendarRangeSerializer(serializers.Serializer[Any]):
    """One inclusive non-working date range of a project's composed calendar (#4170)."""

    start = serializers.DateField(read_only=True)
    end = serializers.DateField(read_only=True)


# Schema-only: ProjectDetailSerializer.get_scheduling_calendar builds the value
# from scheduling.calendars.scheduling_calendar_payload.
class SchedulingCalendarSerializer(serializers.Serializer[Any]):
    """The composed calendar a project's CPM pass schedules with (#4170).

    Unlike ``effective_calendar`` (the resolved base calendar, with only a holiday
    count), this is the overlay of every calendar applied to the project — the base
    plus any layered calendars, with inheritance resolved. ``working_days`` is the
    7-bit weekday mask (bit 0 = Monday) AND-ed across them; ``exceptions`` is the
    union of their non-working date ranges, inclusive, sorted by start. Ranges may
    overlap; a day is non-working if its weekday is off or it falls in any range.
    Detail responses only.
    """

    working_days = serializers.IntegerField(read_only=True, min_value=0, max_value=127)
    exceptions = SchedulingCalendarRangeSerializer(many=True, read_only=True)


# ---------------------------------------------------------------------------
# Composable working calendars (#906, ADR-0251)
# ---------------------------------------------------------------------------

#: Overlay roles a client may assign to an applied calendar. PROJECT is excluded:
#: it names the base ``Project.calendar`` FK and is never stored on a layer row.
_OVERLAY_ROLE_CHOICES = [
    (CalendarRole.HOLIDAYS.value, CalendarRole.HOLIDAYS.label),
    (CalendarRole.WORKSPACE.value, CalendarRole.WORKSPACE.label),
]


class AppliedCalendarSerializer(serializers.Serializer[Any]):
    """One entry in a project's ordered applied-calendars list (#906).

    ``role="project"`` marks the base calendar (its ``layer_id`` is ``null`` — the
    base has no ``ProjectCalendarLayer`` row); every other role is an overlay whose
    ``layer_id`` is its layer UUID.
    """

    layer_id = serializers.UUIDField(allow_null=True)
    role = serializers.ChoiceField(choices=CalendarRole.choices)
    sort_order = serializers.IntegerField()
    calendar = CalendarSerializer()


class AppliedCalendarsSerializer(serializers.Serializer[Any]):
    """GET payload for ``/projects/{pk}/calendars/`` — the composed calendar set."""

    base = CalendarSerializer(allow_null=True)
    overlays = AppliedCalendarSerializer(many=True)
    #: Flat ordered list ``[base, …overlays]`` for direct rendering.
    applied = AppliedCalendarSerializer(many=True)


@extend_schema_serializer(component_name="OverlayInput")
class _OverlayInputSerializer(serializers.Serializer[Any]):
    calendar_id = serializers.UUIDField()
    role = serializers.ChoiceField(
        choices=_OVERLAY_ROLE_CHOICES, default=CalendarRole.HOLIDAYS.value
    )


class ApplyCalendarsSerializer(serializers.Serializer[Any]):
    """PUT payload for ``/projects/{pk}/calendars/`` — atomic replace of the set (#906).

    Rejects an overlay that duplicates another overlay or the base calendar: a
    calendar AND-ed with itself is a schedule no-op and would render as a confusing
    duplicate row. The referenced calendars' existence is validated in the view
    (against the shared org calendar library), where the DB is queried once.
    """

    base_calendar_id = serializers.UUIDField(required=False, allow_null=True)
    overlays = _OverlayInputSerializer(many=True)

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        base_id = attrs.get("base_calendar_id")
        overlay_ids = [o["calendar_id"] for o in attrs["overlays"]]
        if len(overlay_ids) != len(set(overlay_ids)):
            raise serializers.ValidationError(
                {"overlays": "The same calendar cannot be applied as an overlay twice."}
            )
        if base_id is not None and base_id in overlay_ids:
            raise serializers.ValidationError(
                {"overlays": "The base calendar cannot also be applied as an overlay."}
            )
        return attrs


class CalendarPreviewSourceSerializer(serializers.Serializer[Any]):
    """Which applied calendar caused a preview day to be non-working (#906)."""

    role = serializers.ChoiceField(choices=CalendarRole.choices)
    calendar_id = serializers.UUIDField()
    name = serializers.CharField()


class CalendarPreviewDaySerializer(serializers.Serializer[Any]):
    """One day in the effective-working-time preview window (#906)."""

    date = serializers.DateField()
    working = serializers.BooleanField()
    sources = CalendarPreviewSourceSerializer(many=True)


class CalendarPreviewSerializer(serializers.Serializer[Any]):
    """GET payload for ``/projects/{pk}/calendars/preview/`` — days with provenance."""

    start = serializers.DateField()
    end = serializers.DateField()
    days = CalendarPreviewDaySerializer(many=True)


#: OpenAPI schema for the resolved leaf-surface visibility maps (ADR-0193, #956) —
#: a fixed-key object of booleans, one per toggleable surface. Keeps the generated
#: schema precise instead of an untyped ``additionalProperties`` object.
_SURFACE_VISIBILITY_SCHEMA = {
    "type": "object",
    "properties": {
        "reporting": {"type": "boolean"},
        "time_tracking": {"type": "boolean"},
        "baselines": {"type": "boolean"},
        "monte_carlo": {"type": "boolean"},
    },
    "required": ["reporting", "time_tracking", "baselines", "monte_carlo"],
}

# Inline schema for ``surface_visibility_source``: the same four keys, each naming the scope.
_SURFACE_SOURCE_SCHEMA = {
    "type": "object",
    "description": (
        "Which scope supplied each `effective_surface_visibility` entry: `project` for an "
        "explicit choice, `default` for the default of the methodology in force."
    ),
    "properties": {
        surface: {"type": "string", "enum": [SettingSource.PROJECT, SettingSource.DEFAULT]}
        for surface in ("reporting", "time_tracking", "baselines", "monte_carlo")
    },
    "required": ["reporting", "time_tracking", "baselines", "monte_carlo"],
}

# Inline schema for the ``surface_consumers`` map (#3400): the leaf surfaces plus
# ``default_view``, each a boolean "does any client act on this stored value".
_SURFACE_CONSUMERS_SCHEMA = {
    "type": "object",
    "description": (
        "Whether any client acts on each stored view preference. `false` means no "
        "client acts on the value: it is saved and returned, and at most displayed "
        "back. Do not read the matching `effective_surface_visibility` entry, or "
        "`default_view`, as a statement about which views or features a user gets. "
        "It is not a permission signal."
    ),
    "properties": {
        "reporting": {"type": "boolean"},
        "time_tracking": {"type": "boolean"},
        "baselines": {"type": "boolean"},
        "monte_carlo": {"type": "boolean"},
        "default_view": {"type": "boolean"},
    },
    "required": ["reporting", "time_tracking", "baselines", "monte_carlo", "default_view"],
}

# Inline schema for Task.external_link_summary (#767, #2127). A SerializerMethodField
# returning {count, worst_status}; without this hint drf-spectacular guesses ``string``
# from the untyped dict return and the response fails schema conformance.
_EXTERNAL_LINK_SUMMARY_SCHEMA = {
    "type": "object",
    "properties": {
        "count": {"type": "integer"},
        "worst_status": {"type": "string", "nullable": True},
    },
    "required": ["count", "worst_status"],
}


def _require_admin_role(role: int | None, message: str) -> None:
    """Raise a 400 unless ``role`` is at least ADMIN on the container in question.

    ``None`` means the caller has no membership at all, which must fail the gate
    exactly as an insufficient role does — a non-member is not implicitly allowed.
    """
    if role is None or role < Role.ADMIN:
        raise serializers.ValidationError(message)


def _reject_conflicting_settings_sources(attrs: dict[str, Any]) -> None:
    """Create-time cross-field checks for the settings-seeding sources (#1909).

    ``inherit_program_defaults`` seeds a new project from its parent program and
    ``copy_settings_from`` seeds it from another project. They are mutually
    exclusive — one settings source at a time — and inheriting is meaningless
    without a program to inherit from, so both are rejected up front rather than
    resolved to an arbitrary winner in ``create()``.
    """
    if not attrs.get("inherit_program_defaults"):
        return
    if "copy_settings_from" in attrs:
        raise serializers.ValidationError(
            {
                "inherit_program_defaults": (
                    "Cannot combine with copy_settings_from — choose one settings source."
                )
            }
        )
    if not attrs.get("program"):
        raise serializers.ValidationError(
            {"inherit_program_defaults": ("Assign the project to a program to use its defaults.")}
        )


def _validate_key_field(serializer: Any, value: str, kind: str) -> str:
    """Shared ``validate_code`` body for the project and program serializers (ADR-1237)."""
    from trueppm_api.apps.projects.keys import IN_USE_MESSAGE, key_format_error, normalize_key
    from trueppm_api.apps.projects.services import is_key_taken

    raw = (value or "").strip()
    if raw == "":
        return ""
    instance = serializer.instance
    stored = str(instance.code or "") if instance is not None else ""
    if stored and raw.upper() == stored.upper():
        # Unchanged (case-insensitively): grandfathered as stored, never re-validated.
        return stored
    key = normalize_key(raw, kind)
    problem = key_format_error(key, kind)
    if problem is not None:
        raise serializers.ValidationError(problem)
    if is_key_taken(kind, key, exclude=instance):
        raise serializers.ValidationError(IN_USE_MESSAGE)
    return key


def _create_with_key(serializer: Any, validated_data: dict[str, Any]) -> Any:
    """``ModelSerializer.create`` plus the object's first key (ADR-1237 §1).

    A create that omits ``code`` or sends ``""`` gets one derived from the name
    (``source=derived``) — ``code`` is not required, so every existing caller and
    importer keeps working and now gets a key back. The object and its
    ``ObjectKey`` row are written in one transaction; a key lost to a concurrent
    create between validation and insert is a ``400`` on ``code``.
    """
    from django.db import IntegrityError, transaction

    from trueppm_api.apps.projects.keys import IN_USE_MESSAGE
    from trueppm_api.apps.projects.models import ObjectKeySource, Program
    from trueppm_api.apps.projects.services import KeyAssignmentError, assign_key, derive_key

    kind = "program" if serializer.Meta.model is Program else "project"
    code = validated_data.get("code") or ""
    source = ObjectKeySource.USER
    request = serializer.context.get("request")
    try:
        if not code:
            # Inside the try: derive_key's next_free_key can raise
            # KeyAssignmentError past the suffix-attempt cap (security-review
            # Low, perf-check Low) — a caller-correctable 400, not a 500.
            code = derive_key(validated_data.get("name", ""), kind)
            source = ObjectKeySource.DERIVED
        validated_data["code"] = code
        with transaction.atomic():
            instance = serializers.ModelSerializer.create(serializer, validated_data)
            # save=False: ``code`` is already in the INSERT above, so a second
            # save would only cost a history row and a version bump.
            assign_key(
                instance, code, source=source, actor=getattr(request, "user", None), save=False
            )
    except IntegrityError as exc:
        raise serializers.ValidationError({"code": [IN_USE_MESSAGE]}) from exc
    except KeyAssignmentError as exc:
        raise serializers.ValidationError({"code": [str(exc)]}) from exc
    return instance


def _new_program_refusal(program: Program) -> str:
    """Why a project may not join ``program``; a deleted program grants nobody a role."""
    return f"You need at least Program Manager role on '{program.name}' to add this project to it."


def relock_for_write(serializer: Any) -> None:
    """Lock and reload ``serializer.instance``, then re-check the edit against it.

    Call before anything reads the instance as the "before" state of the write; the
    serializer's ``update`` calls it too, for callers with no view, and the second call
    is a no-op. It is the one relock of a request, so an API token's commitment
    refusal (ADR-1464) is decided on what it read. A project takes its programs' rows
    first, then its own (:func:`lock_project_for_write`). A program row takes the lock
    an UPDATE takes anyway (``no_key``), so it does not block the inserts that
    reference it.

    Validation ran against the stale row, so the gates that compare a value with the
    stored one run again: an "unchanged" value may now be a change. A row deleted
    meanwhile is a 404, one archived or closed meanwhile is the view's own 403, and a
    move into a program deleted meanwhile is a 400 on ``program``.
    """
    if getattr(serializer, "_relocked", False):
        return
    instance = serializer.instance
    validated_data = serializer.validated_data
    # The message ``get_object()`` gives for a miss, so losing the race to a delete
    # reads the same as arriving after it.
    gone = f"No {type(instance).__name__} matches the given query."
    try:
        if isinstance(instance, Project):
            lock_project_for_write(instance, getattr(validated_data.get("program"), "pk", None))
        else:
            lock_and_reload(instance, no_key=True)
    except type(instance).DoesNotExist:
        raise NotFound(gone) from None
    if instance.is_deleted:
        raise NotFound(gone)
    request, view = serializer.context.get("request"), serializer.context.get("view")
    if request is not None and view is not None:
        recheck_lifecycle_gate(request, view, instance)
    target = validated_data.get("program")
    if (
        target is not None
        and target.pk != instance.program_id
        and not Program.objects.filter(pk=target.pk, is_deleted=False).exists()
    ):
        # Asked here because the role lookup the check below uses is cached per request.
        raise serializers.ValidationError({"program": [_new_program_refusal(target)]})
    for field in ("program", "calendar", "methodology"):
        check = getattr(serializer, f"validate_{field}", None)
        if check is not None and field in validated_data:
            try:
                check(validated_data[field])
            except serializers.ValidationError as exc:
                raise serializers.ValidationError({field: exc.detail}) from exc
    try:
        serializer.validate(dict(validated_data))
    except serializers.ValidationError as exc:
        raise serializers.ValidationError(serializers.as_serializer_error(exc)) from exc
    serializer._relocked = True


class _RelockOnUpdateMixin:
    """For a serializer that writes a few columns of a row but saves all of them."""

    def update(self, instance: Any, validated_data: dict[str, Any]) -> Any:
        with transaction.atomic(savepoint=False):
            relock_for_write(self)
            return super().update(instance, validated_data)  # type: ignore[misc]


def _assign_key_on_update(serializer: Any, instance: Any, validated_data: dict[str, Any]) -> None:
    """Retire the old key and record the new one before the serializer saves (ADR-1237 §3).

    Runs in the request's transaction, and ``assign_key(save=False)`` leaves the
    single ``save()`` to ``ModelSerializer.update`` — so a rename is one history
    row and one ``server_version`` bump, and it inherits the endpoint's existing
    permission class and agent write gate rather than defining its own.

    A blank-coded object (one a pre-0.4 pod created during the rolling upgrade)
    is healed with a derived key on *any* update, whether or not the write names
    ``code`` — the upgrade notes promise it gets a key the next time it is
    edited, and 0.5's ``code <> ""`` constraint depends on that. A blank ``code``
    sent against an object that already has a key is refused: a key, once
    assigned, is never removed.
    """
    from trueppm_api.apps.projects.models import ObjectKeySource, Program
    from trueppm_api.apps.projects.services import KeyAssignmentError, assign_key, derive_key

    if "code" not in validated_data and instance.code:
        return
    kind = "program" if isinstance(instance, Program) else "project"
    code = validated_data.get("code") or ""
    source = ObjectKeySource.USER
    request = serializer.context.get("request")
    try:
        if not code:
            if instance.code:
                raise serializers.ValidationError({"code": ["A key is required."]})
            # Inside the try: next_free_key's suffix-attempt cap (ADR-1237,
            # security-review Low, perf-check Low) can raise KeyAssignmentError.
            code = derive_key(validated_data.get("name") or instance.name, kind, exclude=instance)
            source = ObjectKeySource.DERIVED
        assign_key(instance, code, source=source, actor=getattr(request, "user", None), save=False)
    except KeyAssignmentError as exc:
        raise serializers.ValidationError({"code": [str(exc)]}) from exc
    validated_data["code"] = instance.code


# One refusal per ``lead`` write, whether the pk names a non-member or no account
# at all (#5003).
_PROJECT_LEAD_REFUSAL = (
    "The selected user must be a member of this project before they can be assigned as lead."
)
_PROGRAM_LEAD_REFUSAL = (
    "The selected user must be a member of this program before they can be assigned as lead."
)
_PROGRAM_LEAD_CREATE_REFUSAL = (
    f"{_PROGRAM_LEAD_REFUSAL} A new program can only start with its creator as lead; "
    "add other members first, then assign the lead."
)


class ProjectSerializer(EmailVisibilityMixin, serializers.ModelSerializer[Project]):
    """Read/write serializer for projects.

    calendar is optional on create — the API will use the board's default
    calendar when omitted.

    estimation_mode controls who may write three-point estimates on tasks.
    Defaults to 'open'; writable by IsProjectScheduler+ only (enforced in
    ProjectViewSet.update via permission check on the field).

    program is optional and writable on update (ADR-0070). Cross-permission
    check: assigning or moving requires the caller to hold ADMIN on the
    *new* program AND ADMIN on this project (and ADMIN on the *old* program
    when reassigning away from one). Enforced in ``validate_program``.

    ``member_count`` and ``percent_complete`` are populated only when the
    viewset annotates them — currently just the ``?program__isnull=true``
    (ungrouped) list branch consumed by the Programs directory (ADR-0171).
    They return ``null`` on every other path so the default project list stays
    a single unaggregated query (the list is deliberately lightweight at
    portfolio scale — see ``ProjectViewSet.get_serializer_class``).
    """

    # Optional settings-template source (#157, ADR-0242). Write-only: naming a
    # source project the caller can read seeds this new project's settings from it
    # at create time (copy-at-create, no live binding). The per-request queryset is
    # scoped to the caller's readable projects in ``__init__`` so it doubles as the
    # IDOR gate — a source the caller can't read fails as ``does_not_exist`` (400),
    # indistinguishable from a nonexistent id (ADR-0242 §5). Popped in ``create``.
    copy_settings_from = serializers.PrimaryKeyRelatedField(
        queryset=Project.objects.none(),
        write_only=True,
        required=False,
        help_text=(
            "Optional. UUID of a project the caller can read; the new project's "
            "settings are copied from it at create time (copy-at-create, not bound)."
        ),
    )
    # Opt-in to seed the new project's settings from its parent program (#1909,
    # completing the "Use program defaults" line of #157). Write-only, create-only.
    # When true, ``program`` must be present (the caller is already ADMIN-gated on it
    # by ``validate_program``, which doubles as the IDOR/RBAC gate — a program the
    # caller cannot administer is rejected before any copy). Copies the program's
    # ``methodology`` and ``visibility`` (see ``PROGRAM_DEFAULT_FIELDS``) — a one-time
    # manual copy, NOT locked/governed inheritance. Mutually exclusive with
    # ``copy_settings_from``. No ``default`` (mirrors ``copy_settings_from``) so it is
    # absent from ``validated_data`` unless explicitly sent.
    inherit_program_defaults = serializers.BooleanField(
        write_only=True,
        required=False,
        help_text=(
            "Optional. When true, seed the new project's methodology and visibility "
            "from its parent program at create time (copy-at-create, not bound). "
            "Requires 'program' to be set; cannot be combined with copy_settings_from."
        ),
    )
    # Create the project in DRAFT rather than ACTIVE (#3233). Write-only, create-only.
    #
    # This is an *intent* flag, deliberately not a writable ``lifecycle`` (#3127 made
    # that read-only and argued the case at length in ``Meta.read_only_fields``: neither
    # transition is a field a client may set, at create or at update, because both have
    # an endpoint that does the surrounding work). Nothing here reopens that. The client
    # says "this plan is not agreed yet"; the server owns what that means, which is the
    # lifecycle value and the ``draft_started_at`` stamp, set together in ``create``.
    #
    # Why it had to exist: ``lifecycle`` defaults to ACTIVE and every DRAFT assignment in
    # the repository was inside a test fixture, so ``POST /projects/{id}/commit/`` returned
    # ``409 already_committed`` for every project that existed. The Draft pill, the Commit
    # button, ``CommitPlanConfirmDialog``, ``commitRefusal``, ``canCommitPlan``,
    # ``draftExclusion`` and 14 server-side exclusion call sites were all built, secured and
    # tested against a state no user could enter.
    #
    # Create-only is enforced in ``validate`` with a 400 rather than DRF's silent strip:
    # a read-only field dropping quietly is defensible for ``lifecycle`` (it matches
    # ``is_archived`` beside it), but this field is new and has no back-compat callers, so
    # a caller who sends it on PATCH should be told it did nothing rather than get a 200.
    # Says the ``methodology`` sent with a create is not a person's choice (#3430): a
    # client that must send a derived value, such as a template's, sets it so the
    # project records no choice. Rejected on update.
    methodology_is_default = serializers.BooleanField(
        write_only=True,
        required=False,
        help_text=(
            "Create only. `true` says the `methodology` in this request is a default the "
            "client filled in, such as a template's, so it is stored but not recorded "
            "as set by the caller."
        ),
    )
    start_as_draft = serializers.BooleanField(
        write_only=True,
        required=False,
        help_text=(
            "Optional, create-only. When true the project is created in the 'draft' "
            "lifecycle instead of 'active' — writable, but excluded from rollup, "
            "portfolio health, search and notifications until POST /projects/{id}/commit/ "
            "captures baseline v1. Rejected on update."
        ),
    )
    member_count = serializers.SerializerMethodField()
    percent_complete = serializers.SerializerMethodField()
    # Count of non-deleted, not-yet-COMPLETE tasks — annotated on the list
    # branch (#960) for the sidebar row badge. ``None`` on unannotated paths
    # (retrieve/create) so no per-row query is triggered.
    open_task_count = serializers.SerializerMethodField()
    is_pinned = serializers.SerializerMethodField()
    # What a project row may print and link for its program (ADR-1740, #558).
    program_name = serializers.SerializerMethodField()
    can_open_program = serializers.SerializerMethodField()
    # Per-project overdue / at-risk task counts (#560) — annotated only on the
    # program-projects list branch (``GET /programs/{id}/projects/``) so the
    # Projects tab reads like a standup dashboard. ``None`` on every other path
    # (no per-row query). "Overdue" = incomplete past its CPM early_finish;
    # "at-risk" reuses the canonical ≤5-working-days-of-float definition.
    overdue_count = serializers.SerializerMethodField()
    at_risk_count = serializers.SerializerMethodField()
    # Caller's own role on this project (ADR-0186 §F, #504). The MCP server's
    # ``caller_role`` enrichment and the web role chip both read this — it must
    # come from the authoritative API, never be inferred client-side. Backed by
    # the viewset's ``_my_role`` annotation (a Subquery over ProjectMembership),
    # so it is one scalar per row, never an N+1. ``my_role`` is the integer
    # ordinal (``Role``); ``my_role_label`` is the human label ("Project Manager").
    # Mirrors ``ProgramSerializer.my_role`` / ``my_role_label``.
    my_role = serializers.SerializerMethodField()
    my_role_label = serializers.SerializerMethodField()
    # Server-derived "may the requesting user enter Author mode" verdict (ADR-0773 §(d)).
    # The Project Designer gates its Read/Author toggle off this rather than comparing
    # ordinals client-side: a client-side ``role >= ROLE_MEMBER`` reproduces the
    # Scheduler trap (ordinally above Member, but refused task content) in a place
    # where no test would catch it. Calls the SAME predicate IsProjectPlanAuthor
    # enforces — one rule, called twice (ADR-0133).
    can_author = serializers.SerializerMethodField()
    # Server-derived "may the requesting user REVERSE a recorded batch write" verdict
    # (web rule 373(d), #3357). Sibling of ``can_author`` and emitted for the same
    # reason: the undo floor sits ABOVE the apply floor, so a caller who cleared the
    # write's gate has learned nothing about the undo's, and a surface that wants to
    # disclose the asymmetry BEFORE the irreversible act cannot wait for the apply
    # response's own ``can_undo`` to tell it. Calls the SAME predicate the undo
    # endpoints enforce — one rule, called three times now (ADR-0133).
    can_undo_batch_operations = serializers.SerializerMethodField()
    # Server-derived "will the live-update WebSocket accept this caller" verdict
    # (#4375). ``ProjectConsumer`` refuses below-Member roles with close 4003; without
    # this field the client could not know that, so a Viewer's tab reconnected and
    # ran the 30 s fallback poll forever. Calls the SAME predicate the consumer
    # enforces — one rule, called twice (ADR-0133).
    can_subscribe_live = serializers.SerializerMethodField()
    # Whether planning detail starts open for this caller (ADR-1766, #2863). A display
    # default, not a permission: clients fold the detail when it is false and never
    # remove it. Emitted so no client compares role ordinals to decide it.
    shows_planning_detail = serializers.SerializerMethodField()
    # The server's own current date for this project, so a client can tell whether a
    # date it is about to commit has already arrived (#3075). Several server rules are
    # gated on the project clock (``scheduling.services.project_today``, #5213) — most
    # visibly the NOT_STARTED → IN_PROGRESS promote in
    # ``TaskEditSerializer._apply_date_gated_start_transition`` — and a client comparing
    # against the *browser's* date gets a different answer across a timezone boundary,
    # which is the one case where the answer matters. Emitted rather than inferred for
    # the same reason ``can_author`` is: re-deriving a server rule on the client is a
    # second implementation that can disagree with the first.
    server_date = serializers.SerializerMethodField()
    # Human label for ``default_member_role`` (ADR-0363, #157) so the settings UI
    # renders "Team Member" without duplicating the ordinal→label map client-side.
    default_member_role_label = serializers.SerializerMethodField()
    # Read-only nested user payload so the General settings page can render the
    # lead's name + initials without a second per-project user fetch. Null when
    # ``lead`` is unset. The write side stays on the plain ``lead`` UUID field —
    # ``lead_detail`` is response-only. Mirrors ``ProgramSerializer`` (#966).
    # ``allow_null`` so the schema declares the nested object nullable — it is
    # emitted as ``null`` whenever ``lead`` is unset (#2127).
    lead_detail = _UserSummarySerializer(source="lead", read_only=True, allow_null=True)
    # Server-resolved iteration-container label (ADR-0116, #1106): project override
    # ?? program override ?? workspace default ?? "Sprint". Clients read THIS, not the
    # raw nullable ``iteration_label`` override — so web/mobile/MCP share one value.
    effective_iteration_label = serializers.SerializerMethodField()
    # The label this project would show if its own override were cleared (program
    # override ?? workspace default ?? "Sprint"). Drives the settings "Inherit (X)"
    # affordance — read-only (ADR-0116, #1106).
    inherited_iteration_label = serializers.SerializerMethodField()
    iteration_label_source = SettingSourceField()
    # Server-resolved sharing settings (ADR-0135, #978): project override ?? program
    # override ?? workspace value. Clients read the ``effective_*`` fields, never the
    # raw nullable overrides. The ``inherited_*`` fields are what the project would
    # show if its own override were cleared — they drive the "Inherit (On/Off)" chip.
    effective_public_sharing = serializers.SerializerMethodField()
    inherited_public_sharing = serializers.SerializerMethodField()
    public_sharing_source = SettingSourceField()
    effective_allow_guests = serializers.SerializerMethodField()
    inherited_allow_guests = serializers.SerializerMethodField()
    allow_guests_source = SettingSourceField()
    # Server-resolved Monte Carlo forecast-history config (ADR-0144, #1232): project
    # override ?? program override ?? workspace value. Clients read the
    # ``effective_mc_history_*`` fields; ``inherited_mc_history_*`` is what the project
    # would show if its own override were cleared (drives the "Inherit (…)" affordance).
    effective_mc_history_enabled = serializers.SerializerMethodField()
    inherited_mc_history_enabled = serializers.SerializerMethodField()
    mc_history_enabled_source = SettingSourceField()
    effective_mc_history_retention_cap = serializers.SerializerMethodField()
    inherited_mc_history_retention_cap = serializers.SerializerMethodField()
    mc_history_retention_cap_source = SettingSourceField()
    effective_mc_history_attribution_audience = serializers.SerializerMethodField()
    inherited_mc_history_attribution_audience = serializers.SerializerMethodField()
    mc_history_attribution_audience_source = SettingSourceField()
    # Server-resolved planning methodology (ADR-0107, issue 955): project ?? program
    # ?? workspace, gated by the workspace override policy. The frontend tab-gate
    # reads THIS (not the raw ``methodology`` override) so web/mobile/MCP share one
    # resolved value. ``inherited_methodology`` is what the project would show if its
    # own value were ignored (program ?? workspace) — drives the settings "Inherited
    # from workspace (X)" affordance and the policy-driven read-only treatment.
    effective_methodology = serializers.SerializerMethodField()
    inherited_methodology = serializers.SerializerMethodField()
    methodology_source = SettingSourceField()
    # What a new task on this project starts as, so a client can say which mode is the
    # unmarked one without copying the rule.
    default_delivery_mode = serializers.SerializerMethodField()
    default_governance_class = serializers.SerializerMethodField()
    # Server-resolved duration-change percent policy (ADR-0151, #414): project ??
    # program ?? workspace. Clients read the ``effective_*`` field, never the raw
    # nullable override; ``inherited_*`` is what the project would resolve to if its
    # own override were cleared (drives the settings "Inherit (X)" affordance).
    effective_task_duration_change_percent_policy = serializers.SerializerMethodField()
    inherited_task_duration_change_percent_policy = serializers.SerializerMethodField()
    task_duration_change_percent_policy_source = SettingSourceField()
    # Server-resolved estimation scale (ADR-0510, #2027): project ?? program ??
    # workspace. Clients read ``effective_estimation_scale`` to pick the point widget;
    # ``inherited_estimation_scale`` is what the project would resolve to if its own
    # override were cleared (drives the settings "Inherit (X)" affordance).
    effective_estimation_scale = serializers.SerializerMethodField()
    inherited_estimation_scale = serializers.SerializerMethodField()
    estimation_scale_source = SettingSourceField()
    # Server-resolved near-critical float threshold, working days (ADR-1381, #4907):
    # project ?? program ?? workspace. ``inherited_*`` is the value if the override were cleared.
    effective_near_critical_threshold_days = serializers.SerializerMethodField()
    inherited_near_critical_threshold_days = serializers.SerializerMethodField()
    near_critical_threshold_days_source = SettingSourceField()
    # Server-resolved sprint-picker "Ready only" default (ADR-0758, #2670): project
    # override ?? program ?? workspace. Clients read ``effective_*`` to seed the
    # picker's default filter state; ``inherited_*`` is what the project would
    # resolve to if its own override were cleared (drives the settings "Inherit
    # (X)" affordance). Advisory only — never a commit-time block.
    effective_sprint_picker_ready_only_default = serializers.SerializerMethodField()
    inherited_sprint_picker_ready_only_default = serializers.SerializerMethodField()
    sprint_picker_ready_only_default_source = SettingSourceField()
    # Server-resolved attachment policy (ADR-0153, #976): project override ??
    # program override ?? workspace value. Clients read the ``effective_*`` fields;
    # ``inherited_*`` is what the project would show if its own override were cleared
    # (drives the "Inherit" affordance). The security denylist is already applied to
    # the resolved type list, so it can never surface a permanently-blocked type.
    effective_attachments_enabled = serializers.SerializerMethodField()
    inherited_attachments_enabled = serializers.SerializerMethodField()
    attachments_enabled_source = SettingSourceField()
    effective_allowed_attachment_types = serializers.SerializerMethodField()
    inherited_allowed_attachment_types = serializers.SerializerMethodField()
    allowed_attachment_types_source = SettingSourceField()
    # Server-resolved MCP/agent read consent (ADR-0678, #2482). Unlike the settings
    # above, this cascade is RESTRICTIVE-ONLY: effective = workspace AND program AND
    # project, so any scope may deny and none may grant over another's denial.
    # ``effective_mcp_enabled`` deliberately EXCLUDES the instance-wide switch
    # (ADR-0497) so the UI shows the team's own decision as a fact distinct from the
    # operator's — the client renders both rather than collapsing them into one
    # confusing "off". ``inherited_mcp_enabled`` is what this scope would resolve to
    # with its own value cleared to "no opinion" (drives the Inherit affordance).
    effective_mcp_enabled = serializers.SerializerMethodField()
    inherited_mcp_enabled = serializers.SerializerMethodField()
    mcp_enabled_source = SettingSourceField()
    # Server-resolved leaf-surface visibility (ADR-0193, #956): per-surface project
    # override ?? the methodology default. Clients read ``effective_surface_visibility``
    # (an object keyed by surface) to gate the reports tab and the in-Schedule
    # baseline/Monte-Carlo sub-surfaces; ``inherited_surface_visibility`` is the
    # methodology-default map — what each toggle falls back to when returned to
    # *inherit* (drives the settings "Inherit (On/Off)" affordance). Hide-only
    # (ADR-0041): the data is always computed; these toggle chrome, not access.
    effective_surface_visibility = serializers.SerializerMethodField()
    inherited_surface_visibility = serializers.SerializerMethodField()
    surface_visibility_source = serializers.SerializerMethodField()
    # Which of those preferences any client acts on (#3400). Without it an agent
    # reads ``time_tracking: false`` as "time tracking is hidden here".
    surface_consumers = serializers.SerializerMethodField()
    # Sprint/story-point UI gate (ADR-0037 amendment), derived — not stored (#1766).
    # A project has two "is this agile" signals: the ``methodology`` preset and this
    # boolean. When the latter was a stored column set once at create time it drifted
    # from ``methodology`` on every later Settings change (create WATERFALL → switch to
    # AGILE and the board never surfaced sprint/points fields, because the stale column
    # still read False). ``effective_methodology`` is already policy-driven
    # computed-on-read (ADR-0107/0108 — a workspace INHERIT policy can flip it with no
    # write to this project), so no stored boolean can track it faithfully. Resolve it
    # the same way the map does: agile features are on for anything that is not pure
    # WATERFALL. Read-only; clients (web/mobile/MCP) read this single resolved value.
    agile_features = serializers.SerializerMethodField()
    # Server-resolved effective working calendar (ADR-0441, #1987): the base calendar
    # this project schedules against after inheritance — project ?? program ?? workspace,
    # or null for the system default (Mon-Fri/8h/UTC). ``calendar_source`` names which
    # scope supplied it so clients (web/mobile/MCP) can explain "why this calendar"
    # without re-deriving the precedence. The raw nullable ``calendar`` override field
    # (already present) is the write path; these two are read-only resolved facts.
    effective_calendar = serializers.SerializerMethodField()
    calendar_source = serializers.SerializerMethodField()

    class Meta:
        model = Project
        fields = [
            "id",
            # Write-only settings-template source (#157, ADR-0242) — see the field
            # declaration above; never appears in read output.
            "copy_settings_from",
            # Write-only opt-in to seed settings from the parent program (#1909) —
            # see the field declaration above; never appears in read output.
            "inherit_program_defaults",
            "start_as_draft",
            "methodology_is_default",
            "server_version",
            "name",
            "description",
            "start_date",
            # Data date for progress-aware forecasting (ADR-0132); null = no
            # explicit anchor (Monte Carlo falls back to today).
            "status_date",
            "calendar",
            # Read-only server-resolved effective calendar + its source scope (ADR-0441).
            "effective_calendar",
            "calendar_source",
            "code",
            "health",
            # The report's age (server-stamped) and its note, and the project's own
            # commitment (ADR-1464). Admin+-gated writes by the allowlist default, and a
            # person only: IsNotTokenForHealthReport refuses every token.
            "health_reported_at",
            "health_report_note",
            "commitment_date",
            "visibility",
            "timezone",
            "default_view",
            "lead",
            "lead_detail",
            "estimation_mode",
            "agile_features",
            "methodology",
            # Board cadence (ADR-0164, #410). Scheduler+-gated write (in
            # _SCHEDULER_WRITABLE_FIELDS, alongside methodology). SPRINT default; not an
            # inheritable override — it's a project-local board setting.
            "board_cadence",
            # Stale-task nudge threshold in days (ADR-0200, #646). Board-level setting;
            # Admin-only write by the allowlist default (deliberately NOT in
            # _SCHEDULER_WRITABLE_FIELDS — it governs notifications, not scheduling).
            "stale_task_threshold_days",
            # Project end-date shift notification threshold in days (#1911). Same
            # shape and gating as stale_task_threshold_days above: Admin-only write
            # by the allowlist default (deliberately NOT in _SCHEDULER_WRITABLE_FIELDS
            # — it governs notifications, not scheduling).
            "end_date_shift_threshold_days",
            # Read-only server-resolved methodology (ADR-0107) — what clients render
            # for tab visibility — and the value inherited if the override were ignored.
            "effective_methodology",
            "inherited_methodology",
            "methodology_source",
            "default_delivery_mode",
            "default_governance_class",
            # Duration-change percent policy OVERRIDE (ADR-0151, #414). Nullable: NULL
            # = inherit program/workspace. Admin+-gated write by the allowlist default
            # (not in _SCHEDULER_WRITABLE_FIELDS, so the validate() gate blocks Scheduler).
            "task_duration_change_percent_policy",
            "effective_task_duration_change_percent_policy",
            "inherited_task_duration_change_percent_policy",
            "task_duration_change_percent_policy_source",
            # Estimation-scale OVERRIDE (ADR-0510, #2027). Nullable: NULL = inherit
            # program/workspace. Scheduler+-writable — it is in _SCHEDULER_WRITABLE_FIELDS
            # (PO/team territory, beside methodology + estimation_mode), so the validate()
            # gate lets a Scheduler set it.
            "estimation_scale",
            "effective_estimation_scale",
            "inherited_estimation_scale",
            "estimation_scale_source",
            # Near-critical float threshold OVERRIDE in working days (ADR-1381, #4907).
            # Nullable: NULL = inherit. Scheduler+-writable at project scope.
            "near_critical_threshold_days",
            "effective_near_critical_threshold_days",
            "inherited_near_critical_threshold_days",
            "near_critical_threshold_days_source",
            # Sprint-picker "Ready only" default OVERRIDE (ADR-0758, #2670). Nullable:
            # NULL = inherit program/workspace. Scheduler+-writable — it is in
            # _SCHEDULER_WRITABLE_FIELDS (PO/team territory, beside estimation_scale),
            # so the validate() gate lets a Scheduler set it.
            "sprint_picker_ready_only_default",
            "effective_sprint_picker_ready_only_default",
            "inherited_sprint_picker_ready_only_default",
            "sprint_picker_ready_only_default_source",
            # Product-backlog prioritization model (ADR-0105 §3). Admin+-gated write,
            # enforced in ProjectViewSet alongside estimation_mode.
            "prioritization_model",
            # Default RBAC role for members added without an explicit role (ADR-0363,
            # #157). Plain project-local setting; constrained to < OWNER in
            # validate_default_member_role. ``_label`` is the read-only human name.
            "default_member_role",
            "default_member_role_label",
            # Iteration-container display label OVERRIDE (ADR-0111/0116). Nullable:
            # NULL = inherit program/workspace. Admin+-gated write by the allowlist
            # default (not in _SCHEDULER_WRITABLE_FIELDS).
            "iteration_label",
            # Read-only server-resolved effective label (ADR-0116) — what clients render.
            "effective_iteration_label",
            # Read-only label the project would inherit if its override were cleared.
            "inherited_iteration_label",
            "iteration_label_source",
            # Sharing overrides (ADR-0135, #978). Nullable: NULL = inherit
            # program/workspace. Admin+-gated write by the allowlist default (not in
            # _SCHEDULER_WRITABLE_FIELDS, so the validate() gate below blocks Scheduler).
            "public_sharing",
            "allow_guests",
            # Read-only server-resolved effective values + inherited-if-cleared values.
            "effective_public_sharing",
            "inherited_public_sharing",
            "public_sharing_source",
            "effective_allow_guests",
            "inherited_allow_guests",
            "allow_guests_source",
            # MC forecast-history overrides (ADR-0144, #1232). Nullable: NULL =
            # inherit program/workspace. Admin+-gated write by the allowlist default
            # (not in _SCHEDULER_WRITABLE_FIELDS, so the validate() gate blocks Scheduler).
            "mc_history_enabled",
            "mc_history_retention_cap",
            "mc_history_attribution_audience",
            "effective_mc_history_enabled",
            "inherited_mc_history_enabled",
            "mc_history_enabled_source",
            "effective_mc_history_retention_cap",
            "inherited_mc_history_retention_cap",
            "mc_history_retention_cap_source",
            "effective_mc_history_attribution_audience",
            "inherited_mc_history_attribution_audience",
            "mc_history_attribution_audience_source",
            # Attachment-policy overrides (ADR-0153, #976). Nullable: NULL = inherit
            # program/workspace; allowed_attachment_types is tri-state (NULL/[]/[...]).
            # Admin+-gated write by the allowlist default (not in
            # _SCHEDULER_WRITABLE_FIELDS, so the validate() gate blocks Scheduler).
            "attachments_enabled",
            "allowed_attachment_types",
            "effective_attachments_enabled",
            "inherited_attachments_enabled",
            "attachments_enabled_source",
            "effective_allowed_attachment_types",
            "inherited_allowed_attachment_types",
            "allowed_attachment_types_source",
            # Team/program MCP read consent (ADR-0678, #2482). Nullable: NULL = "no
            # opinion" (never "yes"), False = closed to agent reads. Admin+-gated
            # write by the allowlist default — deliberately NOT in
            # _SCHEDULER_WRITABLE_FIELDS, so the validate() gate blocks a Scheduler
            # from re-enabling agent reads over the team's Admin decision (T7).
            "mcp_enabled",
            "effective_mcp_enabled",
            "inherited_mcp_enabled",
            "mcp_enabled_source",
            # Leaf-surface visibility overrides (ADR-0193, #956). Nullable: NULL =
            # inherit the methodology default. Admin+-gated write by the allowlist
            # default (not in _SCHEDULER_WRITABLE_FIELDS, so the validate() gate below
            # blocks Scheduler). effective_/inherited_ are read-only resolved maps.
            "show_reporting",
            "show_time_tracking",
            "show_baselines",
            "show_monte_carlo",
            "effective_surface_visibility",
            "inherited_surface_visibility",
            "surface_visibility_source",
            "surface_consumers",
            # Forecast-calibration capture consent (ADR-1511, #4747). Admin+-gated
            # write by the allowlist default (not in _SCHEDULER_WRITABLE_FIELDS): the
            # opt-in is the team's decision, so a Scheduler cannot flip it.
            "forecast_calibration_capture",
            "program",
            "member_count",
            "percent_complete",
            # Budget at completion (ADR-1324, #754). Confidential: present in the
            # payload only for a project Admin+ caller (to_representation) and writable
            # only by one (validate) — a Member or Viewer never receives it.
            "budget",
            # Whether new status-update links publish cost totals (#4810). Same audience
            # as the budget; a signed-in Admin only may change it (validate).
            "show_cost_on_share_links",
            "open_task_count",
            "is_pinned",
            "program_name",
            "can_open_program",
            "overdue_count",
            "at_risk_count",
            # Caller's own role on this project (ADR-0186 §F, #504). Read-only,
            # annotation-backed — drives the MCP ``caller_role`` enrichment.
            "my_role",
            "my_role_label",
            # Whether the caller may enter the Designer's Author mode (ADR-0773 §(d)).
            "can_author",
            # Whether the caller may reverse a recorded batch write (web rule 373(d), #3357).
            "can_undo_batch_operations",
            # Whether the project WebSocket will accept the caller (#4375).
            "can_subscribe_live",
            "shows_planning_detail",
            # The server's today, for client-side previews of date-gated server rules (#3075).
            "server_date",
            # Two separate lifecycles, both read-only, each with its own transition
            # endpoint — see read_only_fields below for why neither is writable here.
            # Archive (#530) is flipped via /archive/ and /unarchive/; draft (#2962)
            # is flipped via /commit/.
            "lifecycle",
            "draft_started_at",
            "is_archived",
            "archived_at",
            "archived_by",
        ]
        read_only_fields = [
            "id",
            "server_version",
            "health_reported_at",
            "lead_detail",
            "my_role",
            "my_role_label",
            "can_author",
            "can_undo_batch_operations",
            "can_subscribe_live",
            "shows_planning_detail",
            "server_date",
            "default_member_role_label",
            "effective_calendar",
            "calendar_source",
            "effective_iteration_label",
            "inherited_iteration_label",
            "effective_methodology",
            "inherited_methodology",
            "default_delivery_mode",
            "default_governance_class",
            "effective_task_duration_change_percent_policy",
            "inherited_task_duration_change_percent_policy",
            "effective_estimation_scale",
            "inherited_estimation_scale",
            "effective_near_critical_threshold_days",
            "inherited_near_critical_threshold_days",
            "effective_sprint_picker_ready_only_default",
            "inherited_sprint_picker_ready_only_default",
            "effective_public_sharing",
            "inherited_public_sharing",
            "effective_allow_guests",
            "inherited_allow_guests",
            "effective_mc_history_enabled",
            "inherited_mc_history_enabled",
            "effective_mc_history_retention_cap",
            "inherited_mc_history_retention_cap",
            "effective_mc_history_attribution_audience",
            "inherited_mc_history_attribution_audience",
            "effective_attachments_enabled",
            "inherited_attachments_enabled",
            "effective_allowed_attachment_types",
            "inherited_allowed_attachment_types",
            "effective_mcp_enabled",
            "inherited_mcp_enabled",
            "effective_surface_visibility",
            "inherited_surface_visibility",
            "surface_consumers",
            # The draft lifecycle is a server-owned transition, not a field (#3127).
            # ``lifecycle`` and ``draft_started_at`` were declared above with a comment
            # calling them read-only and then omitted from this list, so both were
            # writable by any Admin+ PATCH. That is not a cosmetic gap:
            #
            #   * ``active -> draft`` removed the project from program rollup, portfolio
            #     health, omni-search, My Work, the notification fan-out and digest
            #     audience, and the nightly forecast/program-schedule passes — every
            #     surface on the #3128 exclusion list — silently, for everyone, with no
            #     record that anyone asked for it;
            #   * ``draft -> active`` bypassed ``commit_project()`` and therefore captured
            #     no baseline v1, leaving a project that reads as committed with nothing
            #     to measure variance against. It is unrecoverable: ``commit_project()``
            #     refuses a non-draft project, so the anchor can never be laid down
            #     afterwards. commit_moment.py exists precisely to stop the anchor moving,
            #     and this moved it to nothing.
            #
            # Both transitions have an endpoint that does the surrounding work
            # (``POST /commit/``, ``POST /archive/`` + ``/unarchive/``). Neither is a field
            # a client may set, at create or at update.
            #
            # Note the refusal shape, because it is NOT the one ``validate()`` below
            # applies to the Scheduler allowlist: DRF strips read-only fields before
            # ``validate()`` runs, so a payload naming either field gets **200 with the
            # write silently dropped**, not the 400-naming-the-field that allowlist
            # violations get. That is deliberate — it matches the already-read-only
            # ``is_archived`` beside them — but it does mean ``validate()`` no longer
            # sees these two, so do not read that gate as still covering them.
            "lifecycle",
            "draft_started_at",
            "is_archived",
            "archived_at",
            "archived_by",
        ]
        # The audience override is null=True (= inherit) but must not accept an
        # empty string: a blank value matches no enum member and would silently
        # fall through to the most-restrictive ADMIN_OWNER. Reject "" with a 400
        # so the only ways to clear an override are null (inherit) or a real enum.
        # allowed_attachment_types is tri-state (null=inherit, []=explicit empty
        # override, [...]=explicit) — opt back into allow_empty so a "narrow to
        # none" override (ADR-0153) isn't 400'd as an empty list by DRF's default.
        extra_kwargs = {
            "mc_history_attribution_audience": {"allow_blank": False},
            "allowed_attachment_types": {"allow_empty": True},
            "methodology": {
                "help_text": (
                    "Planning methodology preset. On create, when omitted: the "
                    "program's effective methodology if 'program' is set, otherwise "
                    "the workspace default. " + METHODOLOGY_ADVISORY_NOTE
                ),
            },
        }

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        """Scope ``copy_settings_from`` to the caller's readable projects (#157).

        The field is declared with an empty queryset so it can never resolve a
        project the caller cannot read; here we swap in the same membership-scoped
        filter ``ProjectScopedViewSet`` uses for the ``Project`` model — active
        membership (any role, Viewer+), excluding soft-deleted projects, NOT
        filtering archived (an archived template is still a valid source, ADR-0242
        §6). This makes the field its own IDOR gate: a non-member/nonexistent/trashed
        source all fail identically as ``does_not_exist`` (400), leaking nothing.
        """
        super().__init__(*args, **kwargs)
        # #5003: a pk naming no account must read exactly like a non-member's, or
        # the lead write is an account-existence oracle. Both are field-level
        # errors on ``lead``, so sharing ``validate_lead``'s message is enough.
        lead = self.fields.get("lead")
        if isinstance(lead, serializers.PrimaryKeyRelatedField):
            lead.error_messages["does_not_exist"] = _PROJECT_LEAD_REFUSAL
        field = self.fields.get("copy_settings_from")
        request = self.context.get("request")
        if not isinstance(field, serializers.PrimaryKeyRelatedField) or request is None:
            return
        user = getattr(request, "user", None)
        if user is None or not user.is_authenticated:
            return
        member_project_ids = ProjectMembership.objects.filter(
            user=user,
            is_deleted=False,
        ).values_list("project_id", flat=True)
        # select_related the shared calendar so apply_settings_template's FK read on
        # the resolved source doesn't cost a second query on the create path.
        field.queryset = Project.objects.filter(
            pk__in=member_project_ids, is_deleted=False
        ).select_related("calendar")

    def create(self, validated_data: dict[str, Any]) -> Project:
        """Create a project, optionally seeding settings from a template source.

        Two mutually-exclusive copy-at-create sources (validated in ``validate``):
        - ``copy_settings_from``: a readable source *project* — its stored settings
          are copied into any allowlisted field the caller did not pass explicitly
          (ADR-0242 §3: explicit value > copied > model default).
        - ``inherit_program_defaults``: seed ``methodology``/``visibility`` from the
          parent ``program`` (#1909). The program is ADMIN-gated in
          ``validate_program`` and already loaded, so the copy adds no query.

        ``methodology`` precedence is explicit > copied > resolved (program, then
        workspace default; #3453), so an omitted value never falls to the model default.

        Both source markers are non-model fields, so they are popped before create.
        """
        # Read what the request named before any default is copied in below. Save
        # kwargs (the MS Project door passes a resolved value) are not in
        # ``self.validated_data``, so they do not count as a choice (#3430).
        is_default = validated_data.pop("methodology_is_default", False)
        chosen = "methodology" in self.validated_data and not is_default
        validated_data.update(health_report_changes(None, validated_data, now=timezone.now()))
        start_as_draft = validated_data.pop("start_as_draft", False)
        if start_as_draft:
            # The server owns both halves of the transition, which is why this is an
            # intent flag and not a writable `lifecycle` (#3127, #3233). Stamping
            # `draft_started_at` here keeps the pair consistent: nothing else in the
            # create path sets it, and a draft without its stamp cannot be aged.
            validated_data["lifecycle"] = ProjectLifecycle.DRAFT
            validated_data["draft_started_at"] = timezone.now()
        inherit_program = validated_data.pop("inherit_program_defaults", False)
        source = validated_data.pop("copy_settings_from", None)
        if source is not None:
            from .services import apply_settings_template

            apply_settings_template(validated_data, source)
        elif inherit_program:
            # ``validate`` guarantees a program is present when this is set.
            program = validated_data.get("program")
            if program is not None:
                from .services import apply_program_defaults

                apply_program_defaults(validated_data, program)
        if "methodology" not in validated_data:
            # An omitted methodology would otherwise be stored as the model's HYBRID
            # default, which (under SUGGEST) then beats the program/workspace value at
            # read time. Resolve it here, as the MS Project import door does, so the
            # delivery model does not depend on which door the project came through.
            # Only methodology resolves on omission; other program defaults stay opt-in
            # via ``inherit_program_defaults``.
            from .methodology import resolve_new_project_methodology

            validated_data["methodology"] = resolve_new_project_methodology(
                validated_data.get("program"), workspace=self._iteration_workspace()
            )
        if chosen:
            validated_data.update(methodology_stamp())
        return cast("Project", _create_with_key(self, validated_data))

    def update(self, instance: Project, validated_data: dict[str, Any]) -> Project:
        """Route a ``code`` change through ``assign_key``; erase shared cost on switch-off.

        A change to ``health`` also stamps or clears the report's age here, so no
        client can file a report that looks fresher or older than it is (ADR-1464).
        """
        from trueppm_api.apps.projects.share_services import erase_shared_cost

        # ``savepoint=False``: a request is already one transaction (ATOMIC_REQUESTS), and
        # this only makes the lock, the save and the erase one for any other caller.
        with transaction.atomic(savepoint=False):
            relock_for_write(self)
            instance.methodology_supplied = "methodology" in validated_data
            _assign_key_on_update(self, instance, validated_data)
            validated_data.update(
                health_report_changes(instance, validated_data, now=timezone.now())
            )
            project = super().update(instance, validated_data)
            if validated_data.get("show_cost_on_share_links") is False:
                # Whatever this request loaded: the setting may have been turned on, and a
                # link made, since then. The lock also holds off a concurrent mint
                # (_freeze_cost), which then reads "off".
                erase_shared_cost(project)
        return project

    def get_member_count(self, obj: Project) -> int | None:
        """Active membership count — only annotated on the ungrouped list
        branch (ADR-0171). ``None`` elsewhere; never triggers a per-row query."""
        return getattr(obj, "member_count", None)

    def get_percent_complete(self, obj: Project) -> float | None:
        """Task-weighted mean progress — annotated only on the ungrouped list
        branch (ADR-0171). ``None`` when unannotated or the project has no
        tasks. Rounded to one decimal for display stability."""
        value = getattr(obj, "percent_complete", None)
        return round(value, 1) if value is not None else None

    def get_is_pinned(self, obj: Any) -> bool:
        """Whether **the requesting user** has pinned this (#2390, ADR-0627).

        Bound positionally to ``request.user`` by the viewset's ``Exists()``
        annotation — there is no parameter, and no code path, by which a caller
        can ask whether *someone else* pinned it. That is the whole privacy
        design: this field can answer "did I pin it", never "who pinned it" or
        "how many pinned it" (ADR-0627 §D5). ``pinned_at`` is deliberately absent
        here and lives only on the owner's own ``GET /me/pinned/``, because a
        recency timestamp on a shared payload is what would make "she hasn't
        pinned it in weeks" expressible.

        Note this is the *opposite* privacy semantics from ``TaskNote.pinned`` /
        ``TaskAttachment.is_pinned``, which are shared curation any project
        writer may toggle (ADR-0627 §D1.1). Do not reason by analogy between them.

        Defaults to ``False`` rather than ``None`` when unannotated: a missing
        annotation should render an unpinned star, not a broken toggle.
        """
        return bool(getattr(obj, "is_pinned", False))

    def get_can_open_program(self, obj: Any) -> bool:
        """Whether the caller's own program membership lets them use the program's pages.

        Project membership does not reach the program (ADR-0070), so a client that links
        the program from a project row must ask this first. It is membership and not
        "the program record is readable": a WORKSPACE program's record is, but its
        overview, project list and backlog refuse a non-member (ADR-1434). False for a
        project with no program.
        """
        if not obj.program_id:
            return False
        annotated = getattr(obj, "_can_open_program", None)
        if annotated is not None:
            return bool(annotated)
        from trueppm_api.apps.access.permissions import effective_program_role

        # Paths with no annotation (a create response). Cached per request and program.
        request = self.context.get("request")
        return request is not None and effective_program_role(request, obj.program_id) is not None

    def get_program_name(self, obj: Any) -> str | None:
        """The program's name, or null when there is none or it is not the caller's to see.

        A project member always sees it, as in ``program_detail``. A caller who sees the
        project only through WORKSPACE visibility gets it only if they could see the
        program itself (ADR-1434 §4).
        """
        from trueppm_api.apps.projects.models import Visibility

        program = program_of(obj)
        if program is None or program.is_deleted:
            return None
        if (
            _is_workspace_non_member_read(self.context, obj)
            and program.visibility != Visibility.WORKSPACE
            and not self.get_can_open_program(obj)
        ):
            return None
        return program.name

    def get_open_task_count(self, obj: Project) -> int | None:
        """Count of non-deleted, not-yet-COMPLETE tasks — annotated only on the
        list branch (#960). ``None`` elsewhere; never triggers a per-row query."""
        return getattr(obj, "open_task_count", None)

    def get_overdue_count(self, obj: Project) -> int | None:
        """Incomplete tasks past their CPM ``early_finish`` (#560) — annotated
        only on the program-projects branch. ``None`` elsewhere."""
        return getattr(obj, "overdue_count", None)

    def get_at_risk_count(self, obj: Project) -> int | None:
        """Incomplete tasks with ≤5 working days of float (#560) — the canonical
        at-risk definition (cf. ProjectViewSet.status_summary, program_rollup).
        Annotated only on the program-projects branch. ``None`` elsewhere."""
        return getattr(obj, "at_risk_count", None)

    def get_my_role(self, obj: Project) -> int | None:
        """Caller's role ordinal on this project (ADR-0186 §F, #504).

        Backed by the viewset's ``_my_role`` annotation (a Subquery over
        ProjectMembership) so it costs one scalar per row, never an N+1. Falls
        back to ``None`` when the annotation is absent — e.g. a freshly-created
        instance serialized before it is re-fetched through the annotated
        queryset (defensive only). Mirrors ``ProgramSerializer.get_my_role``.
        """
        return getattr(obj, "_my_role", None)

    def get_can_author(self, obj: Project) -> bool:
        """Whether the caller may author this project's plan (ADR-0773 §2).

        Prefers the viewset's ``_my_role`` annotation so a project list costs no
        extra query per row, and falls back to the request-scoped predicate when the
        annotation is absent (a freshly-created instance, or a detail route that does
        not annotate). Both paths end in ``role_can_author_plan``, so the field can
        never disagree with ``IsProjectPlanAuthor``.

        Fails closed to ``False`` without a request.
        """
        from trueppm_api.apps.access.permissions import (
            can_user_author_plan,
            role_can_author_plan,
        )

        # ``hasattr``, not ``is None``: on an annotated list a NULL ``_my_role`` is a
        # final "no membership" (a WORKSPACE non-member row), not "annotation absent";
        # falling through would cost one membership query per such row.
        if hasattr(obj, "_my_role"):
            annotated_role = obj._my_role
            return annotated_role is not None and role_can_author_plan(annotated_role)

        request = self.context.get("request")
        if request is None:
            return False
        return can_user_author_plan(request, obj)

    # Explicit `help_text` rather than letting drf-spectacular lift the docstring:
    # the reasoning below is for the next person to edit this method, and dumping all
    # of it into the published schema puts internal module names and an open tracker
    # question in front of every API consumer. `can_author` emits ~460 characters;
    # unannotated, this one emitted 2,611.
    @extend_schema_field(
        serializers.BooleanField(
            help_text=(
                "Whether the requesting user may reverse a recorded batch write on "
                "this project — the classification cascade and paste-many undo "
                "endpoints. Read-only; the same rule those endpoints enforce. Clients "
                "use it to disclose, before an irreversible batch write, that the "
                "caller will not be able to undo it. Does not answer for structural "
                "operations, whose undo rule is actor-or-Admin."
            )
        )
    )
    def get_can_undo_batch_operations(self, obj: Project) -> bool:
        """Whether the caller may reverse a recorded batch write (web rule 373(d)).

        The pre-act half of the rule #3304 implemented post-act. The cascade's own
        200 already carries a ``can_undo`` computed by this same predicate, but that
        answer arrives *after* the irreversible act — so a surface that wants to say
        "you will not be able to take this back" **before** the user commits it needs
        the verdict on a payload it already holds. This is that payload.

        Resolved exactly like ``can_author``: prefer the viewset's ``_my_role``
        annotation so a project list costs no extra query per row, fall back to the
        request-scoped wrapper when the annotation is absent (a freshly-created
        instance, or a route that does not annotate). Both paths end in
        :func:`role_can_undo_batch_operation`, the function
        ``batch_operation_views._require_admin`` enforces with — so the disclosure and
        the refusal cannot disagree, and if the floor moves (an open question at the
        time of writing, #3355) the disclosure moves with it instead of drifting.

        Deliberately NOT re-derived client-side as ``role >= ROLE_ADMIN``. The rule is
        a threshold today and such a comparison would agree, but the client would then
        hold a second implementation of a floor the server has already said it may
        change — and on the product backlog the authority already in scope is
        ``can_manage_backlog`` (Admin+ **or** the Product Owner facet), which is a
        different rule and answers this question wrong for a PO below Admin.

        **Scope it exactly — the plural in the name is a family, not "all undo".**
        This answers for the ledgers under ``batch_operation_views``, whose refusal
        resolves through the same predicate: the classification cascade and paste-many.
        The CSV-import fix (``csvimport.views._require_project_admin``) and the
        template-application undo (``template_views``) held their own inline copies of
        the identical Admin+ comparison until #3353; both are now callers of
        :func:`role_can_undo_batch_operation`, so the answer is the same for them by
        construction rather than by coincidence. (``template_views``'s separate
        ``_require_project_admin``, which gates *publishing and applying* a template,
        is a different rule that merely shares today's ordinal and is not in the
        family.)
        **Structural operations are a different rule and this field does not answer for
        them**: ``structural_operation_services`` deliberately implements
        *actor-or-Admin* (ADR-0880 §4), so an actor below Admin may reverse their own
        structural operation while this field says ``False``.

        Within that family the floor is a pure function of the caller's role, identical
        for every ledger row. Whether a *particular* operation is still reversible is a
        separate fact (the apply response's ``operation_id``, orthogonal per web rule
        373(b)) and this field must never be read as answering it.

        **It answers the ROLE question only, so it over-reports on an archived project.**
        The undo viewsets carry ``IsProjectNotArchived``, which 403s at every role
        including Owner; this field still returns ``True`` for an Admin there. The
        apply response's ``can_undo`` has the identical property. It fails in the safe
        direction for the disclosure this exists for — the note renders on ``False``
        only, so a wrong ``True`` produces silence rather than false copy — but a caller
        using it to decide whether an undo *request* will succeed will be wrong.

        Fails closed to ``False`` without a request.
        """
        from trueppm_api.apps.access.permissions import (
            can_user_undo_batch_operation,
            role_can_undo_batch_operation,
        )

        # ``hasattr``, not ``is None``: on an annotated list a NULL ``_my_role`` is a
        # final "no membership" (a WORKSPACE non-member row), not "annotation absent";
        # falling through would cost one membership query per such row.
        if hasattr(obj, "_my_role"):
            annotated_role = obj._my_role
            return annotated_role is not None and role_can_undo_batch_operation(annotated_role)

        request = self.context.get("request")
        if request is None:
            return False
        return can_user_undo_batch_operation(request, obj.pk)

    @extend_schema_field(
        serializers.BooleanField(
            help_text=(
                "Whether the project's live-update WebSocket "
                "(`/ws/v1/projects/{id}/`) will accept the requesting user. Read-only; "
                "the same rule the socket enforces. When false the socket refuses the "
                "connect with close code 4003, so clients should not open it and "
                "should refresh from REST instead."
            )
        )
    )
    def get_can_subscribe_live(self, obj: Project) -> bool:
        """Whether ``ProjectConsumer`` will accept this caller's socket (#4375).

        Resolved like ``can_author``: the viewset's ``_my_role`` annotation first, so
        a project list costs no per-row query, then the request-scoped membership
        lookup. Both paths end in :func:`role_can_subscribe_live`, the predicate the
        consumer's connect gate calls, so the advertised floor and the enforced one
        cannot drift. Advisory only — the consumer re-checks on every connect.

        Fails closed to ``False`` without a request.
        """
        from trueppm_api.apps.access.permissions import (
            _membership_role,
            role_can_subscribe_live,
        )

        # ``hasattr``, not ``is None``: on an annotated list a NULL ``_my_role`` is a
        # final "no membership" (a WORKSPACE non-member row), not "annotation absent";
        # falling through would cost one membership query per such row.
        if hasattr(obj, "_my_role"):
            annotated_role = obj._my_role
            return annotated_role is not None and role_can_subscribe_live(annotated_role)

        request = self.context.get("request")
        if request is None:
            return False
        return role_can_subscribe_live(_membership_role(request, str(obj.pk)))

    @extend_schema_field(
        serializers.BooleanField(
            help_text=(
                "Whether planning detail (governance label, delivery mode, dependency "
                "links, baselines, critical-path consequences) starts open for the "
                "requesting user. False for Team Member and Viewer. Read-only, and a "
                "display default rather than a permission: when false, clients fold the "
                "detail behind a disclosure and never remove it."
            )
        )
    )
    def get_shows_planning_detail(self, obj: Project) -> bool:
        """Whether planning detail starts open for this caller (ADR-1766).

        Resolved like ``can_subscribe_live``: the viewset's ``_my_role`` annotation
        first, so a project list costs no per-row query, then the request-scoped
        membership lookup. ``False`` without a request.
        """
        from trueppm_api.apps.access.permissions import (
            _membership_role,
            role_shows_planning_detail,
        )

        if hasattr(obj, "_my_role"):
            return role_shows_planning_detail(obj._my_role)

        request = self.context.get("request")
        if request is None:
            return False
        return role_shows_planning_detail(_membership_role(request, str(obj.pk)))

    @extend_schema_field(serializers.DateField())
    def get_server_date(self, obj: Project) -> str:
        """The server's current date for this project, as the date-gated task rules resolve it.

        ``project_today(project)`` — the exact call
        ``TaskEditSerializer._apply_date_gated_start_transition``, the actual-date
        stamps and the actual-date future bound make (the project clock, #5213) — so a
        client can predict them instead of guessing from the browser clock. Per
        project: it resolves ``Project.timezone``, then the workspace's, then
        ``settings.TIME_ZONE``. Named for what it is rather than "today", because
        whose today it is is precisely the thing that was ambiguous (#3075).
        """
        from trueppm_api.apps.scheduling.services import project_today

        # A project with its own zone never reaches the workspace tier, so only a
        # zoneless one pays the (once-per-payload) workspace read.
        own_zone = (getattr(obj, "timezone", "") or "").strip()
        workspace = None if own_zone else self._server_date_workspace()
        return project_today(obj, workspace=workspace).isoformat()

    def _server_date_workspace(self) -> Any:
        """The workspace timezone, read once per serialized payload, not once per project.

        Cached in the serializer context, which a list serializer shares with every
        child, so a project list pays one workspace read for ``server_date``.
        """
        from types import SimpleNamespace

        from trueppm_api.apps.notifications.services import _workspace_timezone_name

        key = "_server_date_workspace"
        if key not in self.context:
            self.context[key] = SimpleNamespace(timezone=_workspace_timezone_name())
        return self.context[key]

    def _caller_sees_cost(self, obj: Project) -> bool:
        """Whether the caller holds project ADMIN+ (Project Manager) on ``obj`` (ADR-1324 §4).

        Prefers the viewset's ``_my_role`` annotation (one scalar per row, no N+1) and
        falls back to the request-scoped role lookup when it is absent, like
        ``can_author``. Fails closed without a request. No implicit workspace-admin bypass:
        a workspace Admin must hold a membership, which they can confer on
        themselves through a group link (``live_member_project_ids``).
        """
        # ``hasattr``, not ``is None``: on an annotated list a NULL ``_my_role`` means
        # "no membership" and is final. Treating it as "annotation absent" would run
        # the per-row fallback query for every non-member row (perf-check, #754).
        role = getattr(obj, "_my_role", None)
        if not hasattr(obj, "_my_role"):
            request = self.context.get("request")
            if request is None or not getattr(request.user, "is_authenticated", False):
                return False
            from trueppm_api.apps.access.permissions import _membership_role

            role = _membership_role(request, obj.pk)
        return role is not None and role >= Role.ADMIN

    def _validate_show_cost_on_share_links(self, attrs: dict[str, Any]) -> None:
        """Only a signed-in project Admin may change "Show cost on share links" (#4810).

        It publishes confidential figures to readers with no account, so it needs a person
        present, like making the link itself: every API token is refused, a Project
        Manager's own included. Refused below Admin even when the value is unchanged, as
        for ``budget``, so the answer does not reveal the setting. A new project starts
        with it off, whoever creates it.
        """
        field = "show_cost_on_share_links"
        if field not in attrs:
            return
        from trueppm_api.apps.access.permissions import IsNotTokenAuthenticated, _membership_role

        request = self.context.get("request")
        if request is None:
            return
        if self.instance is None:
            if attrs[field]:
                raise serializers.ValidationError(
                    {field: "Turn this on in the project's settings after creating it."}
                )
            return
        if not IsNotTokenAuthenticated().has_permission(request, None):  # type: ignore[arg-type]
            raise serializers.ValidationError(
                {field: "API tokens cannot change whether share links show cost. Sign in."}
            )
        role = _membership_role(request, self.instance.pk)
        if role is None or role < Role.ADMIN:
            raise serializers.ValidationError(
                {field: "You need at least Project Manager role to change this."}
            )

    def _roster_scope(self, instance: Project) -> str:
        return f"project:{instance.pk}"

    def _is_roster_admin(self, request: Any, instance: Project) -> bool:
        # The viewset's `_my_role` annotation is final when present (NULL = no
        # membership), so a list pays no per-row role query.
        if hasattr(instance, "_my_role"):
            role = instance._my_role
        else:
            from trueppm_api.apps.access.permissions import _membership_role

            role = _membership_role(request, instance.pk)
        return role is not None and role >= Role.ADMIN

    def to_representation(self, instance: Project) -> dict[str, Any]:
        """Drop ``budget`` below project ADMIN (ADR-1324 §4, leak path L3).

        Omitted rather than nulled, so a Member cannot even tell whether a budget is
        set. Subclasses with their own narrower field list never carry the key, so
        the check is skipped for them at no cost.
        """
        data: dict[str, Any] = super().to_representation(instance)
        _fill_lead_email(self, data, instance)
        if _is_workspace_non_member_read(self.context, instance):
            # A non-member reading a WORKSPACE row gets the summary record only
            # (ADR-1434 §6). Omitted, not nulled, like ``budget`` below.
            return {k: v for k, v in data.items() if k in WORKSPACE_NON_MEMBER_PROJECT_FIELDS}
        if "budget" in data and not self._caller_sees_cost(instance):
            data.pop("budget")
            data.pop("show_cost_on_share_links", None)
        # Capability scope (#5118): the budget is Resources data ("project cost and
        # rates") on a Schedule-area row, so an agent without Resources read does not
        # get it even when the person it acts for is a Project Manager.
        from trueppm_api.apps.projects.agent_scope import (
            PROJECT_RESOURCE_FIELDS,
            agent_lacks_read,
            strip_paths,
        )

        if agent_lacks_read(self.context.get("request"), "resources"):
            strip_paths(data, PROJECT_RESOURCE_FIELDS)
        return data

    def get_my_role_label(self, obj: Project) -> str | None:
        """Human-readable label for the caller's role (e.g. "Project Manager").

        ``None`` when the caller has no annotated role. Mirrors
        ``ProgramSerializer.get_my_role_label``.

        ``None`` **also** for an ordinal the ``Role`` enum does not define, and that
        branch is not defensive padding: ADR-0072 reserves the 2-99, 101-199, 201-299
        and 301-399 bands for Enterprise custom roles, ``ProjectMembership.role`` is a
        plain ``IntegerField`` whose ``choices`` PostgreSQL does not enforce, and a bare
        ``Role(350)`` raises ``ValueError`` — which DRF does not convert, so it 500s the
        WHOLE response, not this one field. Every *gate* in the tree is written as a
        band comparison and handles such a role correctly; the display path was the one
        place that did not, which meant one Enterprise custom role made the project
        unreadable for whoever held it (#3419). Returning ``None`` is honest — the OSS
        edition genuinely has no name for that ordinal — and every consumer already
        renders the nullable case.
        """
        role = getattr(obj, "_my_role", None)
        if role is None:
            return None
        return Role(role).label if role in Role.values else None

    def get_default_member_role_label(self, obj: Project) -> str:
        """Human label for the project's default new-member role (ADR-0363)."""
        return project_role_label(obj.default_member_role)

    def validate_default_member_role(self, value: int) -> int:
        """Constrain the default to a real role strictly below OWNER (ADR-0363 §4).

        A default of OWNER would make every unspecified add an Owner (a
        privilege-escalation footgun) and, since add-member is Owner-only, a
        resolved OWNER role is not *strictly below* the acting Owner and would
        always fail the grant guard — an unusable default. Values outside the
        five OSS roles are rejected by DRF against the field's choices.
        """
        if value >= Role.OWNER:
            raise serializers.ValidationError(
                "Default member role must be below Project Admin (Owner)."
            )
        return value

    def validate_timezone(self, value: str) -> str:
        """Reject a non-IANA zone; ``""`` is the explicit "inherit" sentinel.

        This is *tier 1* of the quiet-hours chain
        (``notifications.services.resolve_quiet_hours_timezone``), so it outranks the
        workspace default. #3377 added the same validator to
        ``WorkspaceSettingsSerializer`` because that tier had become load-bearing — the
        argument applies here more strongly. ``TaskRecurrenceRuleSerializer``,
        ``UserProfileSerializer``, the digest-timezone validator and
        ``CalendarSerializer`` carry the same check, so every ``timezone`` CharField
        with a serializer write path now rejects at the write.

        Without it a project admin saving ``"Pacific Time"`` gets a 200 and their
        quiet-hours window silently resolves to the workspace or server zone instead,
        defeating a setting they believe they made, with no signal at either end —
        the resolver cannot raise inside a dispatch path, so the write is the only
        place anyone can be told.

        Same form as the siblings: ``ZoneInfo(value)`` in a try/except, not
        ``available_timezones()`` membership.
        """
        from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

        stripped = (value or "").strip()
        if not stripped:
            return ""
        try:
            ZoneInfo(stripped)
        except (ZoneInfoNotFoundError, ValueError, OSError) as exc:
            raise serializers.ValidationError(_UNKNOWN_TIMEZONE_MSG) from exc
        return stripped

    def validate_code(self, value: str) -> str:
        """The project key (ADR-1237 §2): format, reserved words, uniqueness.

        ``""`` passes through: on create the service derives a key from the name,
        and on update ``create``/``update`` below decide what a blank means.
        An *unchanged* value passes as-is, so a grandfathered pre-0.4 code
        (``GA-SEC``, <=12, hyphens) survives an unrelated PATCH that echoes it
        back. Any new value must be ``[A-Z][A-Z0-9]{1,9}``; input is uppercased,
        because comparison is case-insensitive and the UI uppercases as typed.

        Uniqueness is checked here so the common case gets a field error before
        any write; the unique index is what actually decides a race, and
        ``assign_key`` turns that into the same ``400``. The message never names
        the holder (ADR-1237 §6).
        """
        return _validate_key_field(self, value, "project")

    def validate_lead(self, value: Any) -> Any:
        """Lead must hold an active ProjectMembership on this project (#966).

        Mirrors ``ProgramSerializer.validate_lead``. Unsetting (lead=None) is
        always permitted. On create no membership rows exist yet and the only
        member the create will produce is the requester (inserted as OWNER), so
        they are the only accepted lead; ``serializer.save()`` does store a
        submitted ``lead``, so skipping the check there would both assign an
        arbitrary account and reveal which ids exist (#5003). Admin-only
        enforcement is handled in ``validate`` (lead is not in
        ``_SCHEDULER_WRITABLE_FIELDS``), not here.
        """
        if value is None:
            return value
        instance = getattr(self, "instance", None)
        if instance is None:
            request = self.context.get("request")
            if value == getattr(request, "user", None):
                return value
            raise serializers.ValidationError(_PROJECT_LEAD_REFUSAL)
        # Lazy import avoids a circular dep — access imports from projects.
        from trueppm_api.apps.access.models import ProjectMembership

        # ``user__is_active=True`` (#4575): a deactivated user whose
        # membership row was never removed must be refused identically to a
        # non-member, not assignable as lead on an account nobody can log
        # into — mirrors the filter added to ``transfer_project_ownership``.
        has_membership = ProjectMembership.objects.filter(
            project=instance,
            project__is_deleted=False,
            user=value,
            user__is_active=True,
            is_deleted=False,
        ).exists()
        if not has_membership:
            raise serializers.ValidationError(_PROJECT_LEAD_REFUSAL)
        return value

    def validate_program(self, value: Program | None) -> Program | None:
        """Enforce ADR-0070 cross-permission gates on Project.program changes.

        Rules (let X = the program being added/moved-to, A = the program being
        moved-away-from, P = this project):
          - Set/replace: caller must be ADMIN on P AND ADMIN on X.
          - Unset (program → null): caller must be ADMIN on P AND ADMIN on A.
          - Move (program A → B): caller must be ADMIN on P AND ADMIN on A AND ADMIN on B.

        Why the project-side ADMIN: assigning a project to a program is
        program-shaping, which the project's owners should authorize. Why the
        program-side ADMIN: the program's owners must consent to absorbing the
        project. The combined gate prevents one side unilaterally rearranging
        the other's container.

        Returns ``value`` unchanged on success; raises 400 with an actionable
        message on any failure. On create flows (``instance is None``) the
        project-side and old-program checks are skipped — only the new-program
        ADMIN gate applies, so a caller assigning ``program`` at creation must
        already be ADMIN on the target program.
        """
        from trueppm_api.apps.access.permissions import _membership_role, _program_membership_role

        request = self.context.get("request")
        if request is None or not request.user.is_authenticated:
            return value

        instance: Project | None = self.instance
        old_program = program_of(instance) if instance is not None else None
        new_program = value

        # No change — nothing to enforce.
        if (old_program is None and new_program is None) or (
            old_program is not None and new_program is not None and old_program.pk == new_program.pk
        ):
            return value

        # Project-side ADMIN required for any change.
        if instance is not None:
            _require_admin_role(
                _membership_role(request, instance.pk),
                "You need at least Project Manager role on this project to change its program.",
            )

        # Old program ADMIN required when leaving or moving away.
        if old_program is not None:
            _require_admin_role(
                _program_membership_role(request, old_program.pk),
                f"You need at least Program Manager role on '{old_program.name}' "
                "to move this project out of it.",
            )

        # New program ADMIN required when assigning to or moving to a program.
        if new_program is not None:
            _require_admin_role(
                _program_membership_role(request, new_program.pk),
                _new_program_refusal(new_program),
            )

        # After the role gates, so only an Admin of both sides learns edge ids.
        # Project-scoped, so a detached project (no old program) is covered too: a
        # program delete leaves its projects' edges in place (#4492).
        if instance is not None:
            from trueppm_api.apps.projects.program_schedule import (
                refuse_separating_project_edges,
            )

            refuse_separating_project_edges(
                {str(instance.pk): new_program.pk if new_program is not None else None}
            )

        return value

    # Fields a sub-Admin (Scheduler) member may change on an existing project.
    # Everything else under this serializer is a Project Manager concern, so this
    # is an explicit allowlist — any new writable field is Admin-only by default
    # until deliberately added here (#769; ADR-0041 estimation governance).
    _SCHEDULER_WRITABLE_FIELDS = frozenset(
        {
            "methodology",
            "board_cadence",
            "estimation_mode",
            "estimation_scale",
            "near_critical_threshold_days",
            "sprint_picker_ready_only_default",
        }
    )

    def validate_stale_task_threshold_days(self, value: int) -> int:
        """Bound the stale-task nudge threshold to a sane 1–365 day range (ADR-0200).

        Zero would mark every task stale the instant its status is stamped (a nonsense
        firehose); an unbounded value is an accidental "never nudge" that is better
        expressed by the per-user toggle. ``PositiveIntegerField`` already blocks
        negatives at the DB, so this only enforces the lower floor of 1 and an upper
        ceiling of a year.
        """
        if value < 1 or value > 365:
            raise serializers.ValidationError(
                "Stale-task threshold must be between 1 and 365 days."
            )
        return value

    def validate_end_date_shift_threshold_days(self, value: int) -> int:
        """Bound the project end-date shift threshold to a sane 1–365 day range (#1911).

        Same rationale as :meth:`validate_stale_task_threshold_days`: zero would
        notify the PM/Owner cohort on any recompute-to-recompute float noise (a
        nonsense firehose), and ``PositiveIntegerField`` already blocks negatives
        at the DB, so this only enforces the lower floor of 1 and an upper ceiling
        of a year.
        """
        if value < 1 or value > 365:
            raise serializers.ValidationError(
                "End-date shift threshold must be between 1 and 365 days."
            )
        return value

    def validate_iteration_label(self, value: str | None) -> str | None:
        """Strip the override, or clear it to inherit (ADR-0111/0116).

        ``None`` clears the override so the project inherits the program/workspace
        label (ADR-0116) — the "use inherited" affordance PATCHes ``null``. A
        non-null but *empty/whitespace* string is still rejected: it would erase the
        word across every UI surface, and "inherit" already has an explicit
        representation (null). ``max_length=32`` is enforced by the model field.
        """
        if value is None:
            return None
        stripped = value.strip()
        if not stripped:
            raise serializers.ValidationError(
                "Enter a label for the iteration container (e.g. Sprint, Iteration, PI), "
                "or clear it to inherit the program/workspace default."
            )
        return stripped

    def get_effective_iteration_label(self, obj: Project) -> str:
        from .iteration_label import resolve_effective_iteration_label

        return resolve_effective_iteration_label(obj, workspace=self._iteration_workspace())

    def get_inherited_iteration_label(self, obj: Project) -> str:
        """The label shown if this project's override were cleared (ADR-0116).

        Program override ?? workspace default ?? "Sprint" — the project's own
        override is intentionally skipped so the settings UI can show "Inherit (X)"
        regardless of the current override.
        """
        from .iteration_label import DEFAULT_ITERATION_LABEL

        ws = self._iteration_workspace()
        program = program_of(obj)
        program_label = program.iteration_label if program else None
        return program_label or ws.iteration_label or DEFAULT_ITERATION_LABEL

    def validate_calendar(self, value: Calendar | None) -> Calendar | None:
        """Reject a calendar override while a workspace enforcement lock is active.

        ADR-0441: under ``INHERIT`` (always) or ``ENFORCE`` with a registered
        enterprise provider, the workspace calendar is mandatory and a per-project
        override is forbidden. OSS registers no provider, so the lock is inactive and
        the override is allowed. The UI renders the picker read-only under a lock; this
        is the server-side backstop for a direct API write. 403 (policy refusal), not
        400 (bad value). Re-sending the current value is a harmless no-op.
        """
        from rest_framework.exceptions import PermissionDenied

        from .calendar_settings import calendar_override_locked

        instance = self.instance
        current_id = instance.calendar_id if instance is not None else None
        if instance is not None and (value.id if value else None) == current_id:
            return value
        if calendar_override_locked(self._iteration_workspace()):
            raise PermissionDenied(
                "This workspace's calendar policy locks the working calendar to the "
                "workspace default — it can't be overridden per project."
            )
        return value

    @extend_schema_field(EffectiveCalendarSerializer(allow_null=True))
    def get_effective_calendar(self, obj: Project) -> dict[str, Any] | None:
        """The resolved base calendar this project schedules against (ADR-0441).

        ``None`` means the system default (Mon-Fri/8h/UTC) — nothing up the chain sets
        a calendar. Uses the cached workspace singleton so a project list resolves it
        once, not once per row.
        """
        from .calendar_settings import resolve_effective_base_calendar

        cal = resolve_effective_base_calendar(obj, workspace=self._iteration_workspace())
        if cal is None:
            return None
        return EffectiveCalendarSerializer(cal, context=self.context).data

    def get_calendar_source(self, obj: Project) -> str:
        """Which scope supplied ``effective_calendar`` (project/program/workspace/system)."""
        from .calendar_settings import resolve_calendar_source

        return resolve_calendar_source(obj, workspace=self._iteration_workspace())

    def validate_methodology(self, value: str) -> str:
        """Reject a methodology override while a workspace enforcement lock is active.

        ADR-0107 §4: under ``ENFORCE`` *with* a registered enterprise provider the
        workspace default is mandatory and a per-project override is forbidden. OSS
        registers no provider, so ``methodology_override_locked`` is False there and
        the override is allowed (``ENFORCE`` degrades to ``SUGGEST``). ``INHERIT``
        also locks — but the UI renders the picker read-only under INHERIT, so this
        is the server-side backstop for a direct API write. Raising
        ``PermissionDenied`` returns 403 (a policy refusal), not 400 (a bad value).
        """
        from rest_framework.exceptions import PermissionDenied

        from .methodology import methodology_override_locked

        instance = self.instance
        # Only a *change* is blocked; re-sending the current value is a harmless no-op.
        if instance is not None and value == instance.methodology:
            return value
        if methodology_override_locked(self._iteration_workspace()):
            raise PermissionDenied(
                "This workspace's methodology policy locks the delivery model to the "
                "workspace default — it can't be overridden per project."
            )
        return value

    def get_effective_methodology(self, obj: Project) -> str:
        """Resolved methodology preset: own override, else the inherited value.

        Advisory presentation preset, not a constraint: it sets which surfaces clients
        show by default and does not restrict which resources can be created (for
        example, sprints can still be created on a WATERFALL project), although a
        workspace methodology policy can lock the value itself. Do not treat it as the
        gate for what an integration or agent may do.
        """
        from .methodology import resolve_effective_methodology

        return resolve_effective_methodology(obj, workspace=self._iteration_workspace())

    @extend_schema_field(serializers.ChoiceField(choices=DeliveryMode.choices))
    def get_default_delivery_mode(self, obj: Project) -> str:
        """The delivery mode a new task gets here when the caller names none.

        Follows ``effective_methodology`` and ``board_cadence``, so it can change without
        a write to any task. A task carries no "inherited" flag: one that equals this
        value may still have been set by hand.
        """
        from .task_classification_defaults import resolve_default_delivery_mode

        return resolve_default_delivery_mode(self.get_effective_methodology(obj), obj.board_cadence)

    @extend_schema_field(serializers.ChoiceField(choices=GovernanceClass.choices))
    def get_default_governance_class(self, obj: Project) -> str:
        """The governance class a new task gets here when the caller names none."""
        from .task_classification_defaults import resolve_default_governance_class

        return resolve_default_governance_class(self.get_effective_methodology(obj))

    def get_agile_features(self, obj: Project) -> bool:
        """Whether sprint/story-point chrome is surfaced — derived from methodology.

        On (True) for every effective methodology except pure WATERFALL, so the flag
        follows the current ``effective_methodology`` instead of a stored column that
        drifts when the methodology is later changed (#1766).
        """
        from .methodology import resolve_effective_methodology
        from .models import Methodology

        effective = resolve_effective_methodology(obj, workspace=self._iteration_workspace())
        return effective != Methodology.WATERFALL

    def get_inherited_methodology(self, obj: Project) -> str:
        from .methodology import resolve_inherited_methodology

        return resolve_inherited_methodology(obj, workspace=self._iteration_workspace())

    def get_effective_task_duration_change_percent_policy(self, obj: Project) -> str:
        from .task_duration_settings import resolve_effective_duration_policy

        return resolve_effective_duration_policy(obj, workspace=self._iteration_workspace())

    def get_inherited_task_duration_change_percent_policy(self, obj: Project) -> str:
        from .task_duration_settings import resolve_inherited_duration_policy

        return resolve_inherited_duration_policy(obj, workspace=self._iteration_workspace())

    def get_effective_estimation_scale(self, obj: Project) -> str:
        from .estimation_scale import resolve_effective_estimation_scale

        return resolve_effective_estimation_scale(obj, workspace=self._iteration_workspace())

    def get_inherited_estimation_scale(self, obj: Project) -> str:
        from .estimation_scale import resolve_inherited_estimation_scale

        return resolve_inherited_estimation_scale(obj, workspace=self._iteration_workspace())

    def get_effective_near_critical_threshold_days(self, obj: Project) -> int:
        from .near_critical_threshold import resolve_effective_near_critical_threshold

        return resolve_effective_near_critical_threshold(obj, workspace=self._iteration_workspace())

    def get_inherited_near_critical_threshold_days(self, obj: Project) -> int:
        from .near_critical_threshold import resolve_inherited_near_critical_threshold

        return resolve_inherited_near_critical_threshold(obj, workspace=self._iteration_workspace())

    def get_effective_sprint_picker_ready_only_default(self, obj: Project) -> bool:
        from .sprint_picker_settings import resolve_effective_sprint_picker_ready_only

        return resolve_effective_sprint_picker_ready_only(
            obj, workspace=self._iteration_workspace()
        )

    def get_inherited_sprint_picker_ready_only_default(self, obj: Project) -> bool:
        from .sprint_picker_settings import resolve_inherited_sprint_picker_ready_only

        return resolve_inherited_sprint_picker_ready_only(
            obj, workspace=self._iteration_workspace()
        )

    def get_effective_public_sharing(self, obj: Project) -> bool:
        from .sharing_settings import resolve_effective_sharing

        return resolve_effective_sharing(
            obj, "public_sharing", workspace=self._iteration_workspace()
        )

    def get_inherited_public_sharing(self, obj: Project) -> bool:
        from .sharing_settings import resolve_inherited_sharing

        return resolve_inherited_sharing(
            obj, "public_sharing", workspace=self._iteration_workspace()
        )

    def get_effective_allow_guests(self, obj: Project) -> bool:
        from .sharing_settings import resolve_effective_sharing

        return resolve_effective_sharing(obj, "allow_guests", workspace=self._iteration_workspace())

    def get_inherited_allow_guests(self, obj: Project) -> bool:
        from .sharing_settings import resolve_inherited_sharing

        return resolve_inherited_sharing(obj, "allow_guests", workspace=self._iteration_workspace())

    def get_effective_attachments_enabled(self, obj: Project) -> bool:
        from .attachment_policy import resolve_attachments_enabled

        return resolve_attachments_enabled(obj, workspace=self._iteration_workspace())

    def get_inherited_attachments_enabled(self, obj: Project) -> bool:
        from .attachment_policy import resolve_inherited_attachments_enabled

        return resolve_inherited_attachments_enabled(obj, workspace=self._iteration_workspace())

    def get_effective_mcp_enabled(self, obj: Project) -> bool:
        """Whether agents may read this project, per the team-scope cascade (ADR-0678).

        ``include_instance=False``: the ADR-0497 instance switch is a *separate*
        operator fact the settings UI shows on its own row. Folding it in here would
        make the team's toggle read "off" for a reason the team cannot act on.
        """
        from .mcp_settings import resolve_mcp_enabled

        return resolve_mcp_enabled(
            obj, workspace=self._iteration_workspace(), include_instance=False
        )

    def get_inherited_mcp_enabled(self, obj: Project) -> bool:
        from .mcp_settings import resolve_inherited_mcp_enabled

        return resolve_inherited_mcp_enabled(obj, workspace=self._iteration_workspace())

    def get_effective_allowed_attachment_types(self, obj: Project) -> list[str]:
        from .attachment_policy import resolve_effective_attachment_types

        return resolve_effective_attachment_types(obj, workspace=self._iteration_workspace())

    def get_inherited_allowed_attachment_types(self, obj: Project) -> list[str]:
        from .attachment_policy import resolve_inherited_attachment_types

        return resolve_inherited_attachment_types(obj, workspace=self._iteration_workspace())

    @extend_schema_field(_SURFACE_VISIBILITY_SCHEMA)
    def get_effective_surface_visibility(self, obj: Project) -> dict[str, bool]:
        from .surface_visibility import resolve_effective_visibility

        return resolve_effective_visibility(obj, workspace=self._iteration_workspace())

    @extend_schema_field(_SURFACE_VISIBILITY_SCHEMA)
    def get_inherited_surface_visibility(self, obj: Project) -> dict[str, bool]:
        from .surface_visibility import resolve_inherited_visibility

        return resolve_inherited_visibility(obj, workspace=self._iteration_workspace())

    @extend_schema_field(_SURFACE_SOURCE_SCHEMA)
    def get_surface_visibility_source(self, obj: Project) -> dict[str, str]:
        from .settings_provenance import resolve_surface_visibility_source

        return resolve_surface_visibility_source(obj)

    @extend_schema_field(_SURFACE_CONSUMERS_SCHEMA)
    def get_surface_consumers(self, obj: Project) -> dict[str, bool]:
        """Which stored view preferences some client acts on (same for every project)."""
        from .surface_visibility import SURFACE_CONSUMERS

        return dict(SURFACE_CONSUMERS)

    def validate_allowed_attachment_types(self, value: list[str] | None) -> list[str] | None:
        """Normalize + reject security-denied types on the project override (ADR-0153).

        ``None`` = inherit (unchanged); ``[]`` = explicit empty override. Mirrors the
        Workspace root validator so a denied type can't be stored on a child scope.
        """
        if value is None:
            return None
        from .attachment_policy import DeniedAttachmentType, clean_attachment_type_list

        try:
            return clean_attachment_type_list(value)
        except DeniedAttachmentType as exc:
            raise serializers.ValidationError(
                f"{exc.args[0]!r} is blocked for security and cannot be allowed."
            ) from exc

    def get_effective_mc_history_enabled(self, obj: Project) -> bool:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            resolve_effective_mc_history,
        )

        # The resolver is key-agnostic (returns bool/int/str by key), so it is typed
        # Any; cast to the concrete type this field declares.
        return cast(
            bool,
            resolve_effective_mc_history(
                obj, "mc_history_enabled", workspace=self._iteration_workspace()
            ),
        )

    def get_inherited_mc_history_enabled(self, obj: Project) -> bool:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            resolve_inherited_mc_history,
        )

        return cast(
            bool,
            resolve_inherited_mc_history(
                obj, "mc_history_enabled", workspace=self._iteration_workspace()
            ),
        )

    def get_effective_mc_history_retention_cap(self, obj: Project) -> int:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            resolve_effective_mc_history,
        )

        return cast(
            int,
            resolve_effective_mc_history(
                obj, "mc_history_retention_cap", workspace=self._iteration_workspace()
            ),
        )

    def get_inherited_mc_history_retention_cap(self, obj: Project) -> int:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            resolve_inherited_mc_history,
        )

        return cast(
            int,
            resolve_inherited_mc_history(
                obj, "mc_history_retention_cap", workspace=self._iteration_workspace()
            ),
        )

    def get_effective_mc_history_attribution_audience(self, obj: Project) -> str:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            resolve_effective_mc_history,
        )

        return cast(
            str,
            resolve_effective_mc_history(
                obj, "mc_history_attribution_audience", workspace=self._iteration_workspace()
            ),
        )

    def get_inherited_mc_history_attribution_audience(self, obj: Project) -> str:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            resolve_inherited_mc_history,
        )

        return cast(
            str,
            resolve_inherited_mc_history(
                obj, "mc_history_attribution_audience", workspace=self._iteration_workspace()
            ),
        )

    def settings_workspace(self) -> Workspace:
        """The cached workspace, for ``SettingSourceField``."""
        return self._iteration_workspace()

    def _iteration_workspace(self) -> Workspace:
        """Load the Workspace singleton once per serializer instance.

        A list of N projects then resolves its effective labels (and sharing
        settings, ADR-0135) with a single Workspace query, not N (ADR-0116 perf
        note; ``program`` is select_related in the viewset so the program tier
        adds no per-row query either).
        """
        ws = getattr(self, "_ws_cache", None)
        if ws is None:
            from django.db.models import prefetch_related_objects

            from trueppm_api.apps.workspace.models import Workspace

            ws = Workspace.load()
            # Warm the workspace calendar's exceptions once (ADR-0441): a project that
            # inherits its base calendar from the workspace reads
            # effective_calendar.holiday_count off this shared instance, so without the
            # prefetch every such row in a list would re-query the exceptions (N+1).
            if ws.calendar is not None:
                prefetch_related_objects([ws.calendar], "exceptions")
            self._ws_cache = ws
        return ws

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        """Field-level governance for edits below Admin (#769).

        The viewset gates update/partial_update at Scheduler+, so Viewer/Member
        never reach here. A Scheduler may change only the scheduling-governance
        fields (methodology, estimation_mode); attempting to change a general
        project setting (name, dates, calendar, …) is rejected with 400 rather
        than silently dropped. Admin+ bypasses the check. ``program`` carries its
        own ADR-0070 gate in ``validate_program`` and is not re-checked here.
        """
        attrs = super().validate(attrs)
        instance = self.instance
        self._validate_show_cost_on_share_links(attrs)
        # copy_settings_from is a create-only template source (#157, ADR-0242).
        # Reject it on update rather than let ModelSerializer.update() set a bogus
        # non-field attribute, and so it never trips the below-Admin field gate.
        if instance is not None and "copy_settings_from" in attrs:
            raise serializers.ValidationError({"copy_settings_from": _CREATE_ONLY_FIELD_MSG})
        # inherit_program_defaults is likewise a create-only source (#1909). Pop it on
        # update so it never reaches ModelSerializer.update() as a bogus non-field
        # attribute or trips the below-Admin field gate; reject only if truthy.
        if instance is not None and attrs.pop("inherit_program_defaults", False):
            raise serializers.ValidationError({"inherit_program_defaults": _CREATE_ONLY_FIELD_MSG})
        # start_as_draft is create-only too (#3233). Same pop-then-reject shape and for
        # the same two reasons: popped so it never reaches ModelSerializer.update() as a
        # bogus non-field attribute or trips the below-Admin field gate below, and
        # rejected only when truthy so `start_as_draft: false` on a PATCH is a no-op
        # rather than an error. Entering draft after creation is not this field's job and
        # is not currently reachable by design — `commit_project()` is the only lifecycle
        # transition with an endpoint, and it runs one way (#3127).
        if instance is not None and attrs.pop("start_as_draft", False):
            raise serializers.ValidationError({"start_as_draft": _CREATE_ONLY_FIELD_MSG})
        if instance is not None and attrs.pop("methodology_is_default", False):
            raise serializers.ValidationError({"methodology_is_default": _CREATE_ONLY_FIELD_MSG})
        if instance is None:
            _reject_conflicting_settings_sources(attrs)
            return attrs
        request = self.context.get("request")
        if request is None or not request.user.is_authenticated:
            return attrs

        from trueppm_api.apps.access.permissions import _membership_role

        role = _membership_role(request, instance.pk)
        if role is not None and role >= Role.ADMIN:
            return attrs

        # ``budget`` is refused below Admin whether or not the value changes
        # (ADR-1324 §4, leak path L4). The generic gate below rejects only *changed*
        # fields, which for a field the Scheduler cannot read is an equality oracle:
        # PATCH budget=X → 200 when X is right, 400 when wrong, so a binary search
        # recovers the amount.
        if "budget" in attrs:
            raise serializers.ValidationError(
                {"budget": "You need at least Project Manager role to set the budget."}
            )

        changed_admin_only = sorted(
            field
            for field, value in attrs.items()
            if field not in self._SCHEDULER_WRITABLE_FIELDS
            and field != "program"
            and getattr(instance, field, None) != value
        )
        if changed_admin_only:
            raise serializers.ValidationError(
                "You need at least Project Manager role to change project settings "
                f"({', '.join(changed_admin_only)}). A Scheduler may change only "
                "methodology and estimation_mode."
            )
        return attrs


class SkippedLinkSerializer(serializers.Serializer[Any]):
    """A dependency link a project restore left tombstoned (#4913)."""

    id = serializers.UUIDField(read_only=True)
    predecessor = serializers.UUIDField(source="predecessor_id", read_only=True)
    successor = serializers.UUIDField(source="successor_id", read_only=True)
    dep_type = serializers.CharField(read_only=True)
    lag = serializers.IntegerField(read_only=True)


class ProjectRestoreSerializer(ProjectSerializer):
    """The restored project plus the links the restore left behind (#4913).

    ``skipped_links`` is empty on a clean restore. A link appears only when reviving
    it would run summary-to-own-descendant, which the scheduler refuses on every
    recalculation; it stays in the trash and every other row comes back.
    """

    skipped_links = SkippedLinkSerializer(many=True, read_only=True, default=list)

    class Meta(ProjectSerializer.Meta):
        fields = [*ProjectSerializer.Meta.fields, "skipped_links"]


class ProgramSplitDraftSerializer(serializers.Serializer[Any]):
    """One draft project the caller may name and assign in a split."""

    id = serializers.UUIDField()
    name = serializers.CharField()


class ProgramSplitDraftsSerializer(serializers.Serializer[Any]):
    """Response of ``GET /programs/{id}/split-drafts/`` (#1276).

    ``hidden_count`` covers drafts the caller may not be shown: ones they are
    not a member of and, for an agent token, ones whose project has MCP access
    off. They are counted, never named.
    """

    projects = ProgramSplitDraftSerializer(many=True)
    hidden_count = serializers.IntegerField()


class ProgramProjectRowSerializer(ProjectSerializer):
    """One row of a program's project roster — deliberately far narrower than its parent.

    Serves ``GET /api/v1/programs/{pk}/projects/`` (#3439). That action is gated by
    ``IsProgramMember``, which tests membership *existence* only, so a program **Viewer**
    reaches it — and the action lists every non-draft project in the program, including
    ones the caller holds no ``ProjectMembership`` on. Serving ``ProjectSerializer``
    there handed that Viewer 86 fields per row, among them the project lead's email
    address (``lead_detail``), the team's agent-read consent decision (``mcp_enabled``
    and its resolutions, ADR-0678 §T7), the public-sharing and guest posture, the
    attachment policy, the MC forecast-history attribution audience, and the
    surface-visibility map — all live governance decisions belonging to a project the
    caller cannot open.

    **What this row is, and the rule for extending it.** A roster row answers *which
    projects are in this program, and how are they doing* — identity, dates, health,
    lifecycle, and the rollup counts the Projects tab renders as standup chips. It
    answers nothing about **who runs a project, who may reach it, or what it has
    consented to**: no lead, no membership defaults, no sharing or guest posture, no
    agent-read consent, no attachment or retention policy. Before adding a field, ask
    which of those it is; the second kind belongs on ``GET /projects/{id}/``, which is
    membership-gated by ``ProjectViewSet`` and is where the web already reads all of it.

    **The methodology/iteration fields are a deliberate, narrow exception to that rule,
    and worth naming as one** — they *are* project settings (``methodology`` is
    Scheduler+-writable under ADR-0107, ``iteration_label`` is Admin+), so a reader
    applying the paragraph above strictly would remove them. They stay because they are
    **display chrome for the roster itself**: methodology decides which tabs a row links
    to and how its iteration container is labelled, so a roster that omits them renders
    wrong rather than rendering less. The line being drawn is *presentation policy* (in)
    versus *access and disclosure policy* (out) — not "is it a setting". A field that
    governs who can see or do something is out even when a client wants it.

    The caller-scoped fields are the deliberate exception and are not a disclosure: each
    answers only about *the requesting user*. ``is_pinned`` is bound positionally to
    ``request.user`` by the viewset's ``Exists()`` annotation (#2553, ADR-0627 §D5), and
    ``my_role`` / ``my_role_label`` / ``can_author`` / ``can_undo_batch_operations`` all
    ride the ``_my_role`` Subquery (#3357). Dropping them here would silently re-open
    both of those defects, which is why they are pinned by tests rather than left to
    judgement.

    Narrowing the *serializer* rather than the *row set* is the deliberate half of the
    fix. A program member is meant to see that a project exists — that is what a program
    is — and this mirrors the sibling ``program_schedule`` action, which likewise keeps
    non-member rows and redacts them to the ADR-0120 §D5 minimal card instead of hiding
    them.
    """

    # Bulk-methodology impact-preview counts (#3296) — what a WATERFALL flip
    # hides (sprints, backlog stories) and what an AGILE flip hides (baselines,
    # dependency edges), annotated per row by the `projects` action's Subquery
    # aggregates. `SerializerMethodField` + defensive `getattr` for the same
    # reason as `overdue_count`/`at_risk_count` above: the annotation exists only
    # on this action's queryset, not on every queryset this serializer could see.
    sprint_count = serializers.SerializerMethodField()
    backlog_story_count = serializers.SerializerMethodField()
    baseline_count = serializers.SerializerMethodField()
    dependency_count = serializers.SerializerMethodField()

    class Meta(ProjectSerializer.Meta):
        # Every field is read-only: this serializer is only ever used to render a
        # response. The program-projects action is GET-only and there is no write path
        # that reaches this class.
        fields = [
            # Identity and placement.
            "id",
            "name",
            "code",
            "program",
            # The roster's sort key. Project has no stored end date — a finish is a CPM
            # output, not a column — so there is no companion field to expose here.
            "start_date",
            # Display chrome — see the exception named in the class docstring. The
            # resolved `effective_` value is what a row renders; `inherited_methodology`
            # additionally backs the settings matrix's deviation column, which is why it
            # has an `inherited_` companion and `iteration_label` does not (the matrix
            # diffs methodology only).
            "methodology",
            "effective_methodology",
            "inherited_methodology",
            "iteration_label",
            "effective_iteration_label",
            # Progress / state.
            "health",
            "lifecycle",
            "is_archived",
            # Per-project rollup counts annotated by the action itself (#560).
            "overdue_count",
            "at_risk_count",
            # Bulk-methodology impact-preview counts (#3296) — see field declarations.
            "sprint_count",
            "backlog_story_count",
            "baseline_count",
            "dependency_count",
            # Caller-scoped — each answers only about the requesting user. See the
            # class docstring; removing any of these reverts #2553 or #3357.
            "is_pinned",
            "my_role",
            "my_role_label",
            "can_author",
            "can_undo_batch_operations",
        ]
        read_only_fields = fields

    @extend_schema_field(
        serializers.IntegerField(
            help_text="Sprints in this project. Read-only; a WATERFALL methodology hides them."
        )
    )
    def get_sprint_count(self, obj: Project) -> int | None:
        return getattr(obj, "sprint_count", None)

    @extend_schema_field(
        serializers.IntegerField(
            help_text=(
                "Product-backlog stories in this project (status=BACKLOG, no sprint, "
                "non-epic) — the same scope the product-backlog view lists. Read-only; "
                "a WATERFALL methodology hides the product-backlog view."
            )
        )
    )
    def get_backlog_story_count(self, obj: Project) -> int | None:
        return getattr(obj, "backlog_story_count", None)

    @extend_schema_field(
        serializers.IntegerField(
            help_text="Baselines saved on this project. Read-only; an AGILE methodology hides them."
        )
    )
    def get_baseline_count(self, obj: Project) -> int | None:
        return getattr(obj, "baseline_count", None)

    @extend_schema_field(
        serializers.IntegerField(
            help_text=(
                "Live (non-deleted) dependency edges whose predecessor is in this "
                "project. Read-only; an AGILE methodology hides the Schedule view "
                "these edges render on."
            )
        )
    )
    def get_dependency_count(self, obj: Project) -> int | None:
        return getattr(obj, "dependency_count", None)

    # Both overrides carry an explicit `help_text` for the same reason the parent's
    # `can_undo_batch_operations` does: without one, drf-spectacular lifts the docstring
    # into the published schema, and these docstrings are addressed to the next person
    # editing this class — internal module names, an N+1 rationale and a Sphinx
    # cross-reference — not to an API consumer. The text below is the parent's
    # consumer-facing wording, kept identical so the two routes describe the same field
    # the same way.
    @extend_schema_field(
        serializers.BooleanField(
            help_text=(
                "Whether the requesting user may author this project's plan. Read-only; "
                "the same rule the plan-authoring endpoints enforce. `false` on a "
                "project the caller holds no membership on."
            )
        )
    )
    def get_can_author(self, obj: Project) -> bool:
        """Annotation-only override of the parent's resolution — never a per-row query.

        The parent falls back to ``can_user_author_plan(request, obj)`` when ``_my_role``
        is absent. On this route that fallback is not a safety net but an N+1 waiting to
        fire: the action lists projects the caller is **not** a member of, and for every
        such row ``_my_role`` annotates to SQL ``NULL`` — indistinguishable, to
        ``getattr``, from "not annotated at all". The parent would therefore run one
        membership query per non-member row, which is exactly what
        ``test_projects_endpoint_resolves_roles_without_a_query_per_row`` exists to
        forbid, and what previously made passing ``context`` unsafe here.

        The annotation is unconditional on this route (the action is ``IsAuthenticated``,
        and the ``_my_role`` Subquery is added for every authenticated caller), so there
        is nothing for a fallback to rescue. ``NULL`` means no membership, which means
        no authoring right — the same answer ``role_can_author_plan`` gives, reached
        without the query.
        """
        from trueppm_api.apps.access.permissions import role_can_author_plan

        role = getattr(obj, "_my_role", None)
        return False if role is None else role_can_author_plan(role)

    @extend_schema_field(
        serializers.BooleanField(
            help_text=(
                "Whether the requesting user may reverse a recorded batch write on "
                "this project — the classification cascade and paste-many undo "
                "endpoints. Read-only; the same rule those endpoints enforce. Clients "
                "use it to disclose, before an irreversible batch write, that the "
                "caller will not be able to undo it. Does not answer for structural "
                "operations, whose undo rule is actor-or-Admin."
            )
        )
    )
    def get_can_undo_batch_operations(self, obj: Project) -> bool:
        """Annotation-only override, for the same reason as :meth:`get_can_author`."""
        from trueppm_api.apps.access.permissions import role_can_undo_batch_operation

        role = getattr(obj, "_my_role", None)
        return False if role is None else role_can_undo_batch_operation(role)


class ExportEncryptionSerializer(serializers.Serializer[Any]):
    """Opt-in encryption for one async export bundle (#2400, ADR-0634 §5).

    ``validate`` checks the choice cheaply (passphrase length, age key syntax) and
    returns an in-memory ``EncryptionRequest`` under ``encryption``. The scrypt
    derivation is deferred to the enqueue service, after its in-flight de-dupe, so
    a request about to be refused with a 409 spends no scrypt; only the derived
    public key ever reaches the job row, the outbox or the broker. The passphrase
    field is write-only and never echoed, logged, or included in an error message.
    """

    mode = serializers.ChoiceField(choices=["passphrase", "recipient"])
    passphrase = serializers.CharField(
        required=False, write_only=True, trim_whitespace=False, max_length=1024
    )
    recipient = serializers.CharField(required=False, max_length=256)

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        from trueppm_api.apps.projects.export_crypto import (
            ExportCryptoError,
            encryption_request,
        )

        mode = attrs["mode"]
        field = "passphrase" if mode == "passphrase" else "recipient"
        value = attrs.get(field)
        if not value:
            message = (
                "Enter a passphrase."
                if mode == "passphrase"
                else "Paste an age public key (it starts with age1)."
            )
            raise serializers.ValidationError({field: [message]})
        try:
            attrs["encryption"] = encryption_request(mode, **{field: value})
        except ExportCryptoError as exc:
            raise serializers.ValidationError({field: [str(exc)]}) from exc
        attrs.pop("passphrase", None)
        return attrs


class ExportStartSerializer(serializers.Serializer[Any]):
    """Optional body of ``POST .../export/``. An empty body queues a plaintext bundle."""

    encryption = ExportEncryptionSerializer(required=False, allow_null=True)


class ProjectExportJobSerializer(serializers.ModelSerializer[ProjectExportJob]):
    """Read serializer for an async project export job's status + download (ADR-0219).

    Mirrors ``workspace.WorkspaceExportJobSerializer`` (ADR-0174): exposes the job
    lifecycle and a ``download_url`` present only once the archive is ready. The URL
    is a relative API path (never a raw storage URL) so the archive is always fetched
    through the Admin-gated download endpoint.
    """

    download_url = serializers.SerializerMethodField()

    class Meta:
        model = ProjectExportJob
        fields = [
            "id",
            "project",
            "status",
            "file_size",
            "file_sha256",
            "encryption_mode",
            "error_detail",
            "expires_at",
            "created_at",
            "started_at",
            "completed_at",
            "download_url",
        ]
        read_only_fields = fields

    def get_download_url(self, obj: ProjectExportJob) -> str | None:
        if obj.status != ExportJobStatus.SUCCESS:
            return None
        return f"/api/v1/projects/{obj.project_id}/export/jobs/{obj.id}/download/"


class ProgramExportJobSerializer(serializers.ModelSerializer[ProgramExportJob]):
    """Read serializer for an async program export job's status + download (#1958).

    The program-grain sibling of :class:`ProjectExportJobSerializer`: exposes the
    job lifecycle and a ``download_url`` present only once the archive is ready. The
    URL is a relative API path (never a raw storage URL) so the archive is always
    fetched through the Admin-gated download endpoint.
    """

    download_url = serializers.SerializerMethodField()

    class Meta:
        model = ProgramExportJob
        fields = [
            "id",
            "program",
            "status",
            "file_size",
            "file_sha256",
            "encryption_mode",
            "error_detail",
            "expires_at",
            "created_at",
            "started_at",
            "completed_at",
            "download_url",
        ]
        read_only_fields = fields

    def get_download_url(self, obj: ProgramExportJob) -> str | None:
        if obj.status != ExportJobStatus.SUCCESS:
            return None
        # #4310 (GAP 3): the download is served only to the requester, so the link is
        # withheld from every other admin who can read this job's metadata. Without a
        # request in context the caller is not known, and the link is withheld too.
        request = self.context.get("request")
        if request is None or obj.requested_by_id != request.user.pk:
            return None
        return f"/api/v1/programs/{obj.program_id}/export/jobs/{obj.id}/download/"


class ProgramImportJobSerializer(serializers.ModelSerializer[ProgramImportJob]):
    """Read serializer for an async program seed import job (ADR-0726, #2574).

    What the client polls after its ``202``. ``result_summary`` carries the entity
    counts on success and ``error_detail`` the reason on failure — both live on the
    row rather than only in the worker log, because an async import failure has to
    be visible on the surface that launched it or the job handle buys nothing.

    ``file_path`` is deliberately **not** exposed: it is a storage key for the
    uploaded payload, and the job status surface is not a file-read surface.
    """

    class Meta:
        model = ProgramImportJob
        fields = [
            "id",
            "program",
            "status",
            "filename",
            "replace",
            "replaced_program_id",
            "result_summary",
            "error_detail",
            "expires_at",
            "created_at",
            "started_at",
            "completed_at",
        ]
        read_only_fields = fields


@extend_schema_serializer(component_name="SeedImport")
class SeedImportRequestSerializer(serializers.Serializer[Any]):
    """The two consent fields on ``POST /programs/import/`` (ADR-0726 §1).

    Declared as a serializer rather than read off ``request.data`` so
    drf-spectacular describes them and the OpenAPI schema tells a client how to
    confirm a destructive re-import without reading the source.

    ``replace`` is the blunt confirmation. ``expected_program_id`` is the
    compare-and-swap: when supplied it must equal the program that would actually
    be replaced, which protects a client acting on an earlier dry run from a
    collision set that moved underneath it. Neither is required — and the default
    of both absent is a refusal, which is the point.

    The seed document itself arrives as a multipart ``file`` or as the JSON body,
    so this serializer deliberately validates neither.
    """

    replace = serializers.BooleanField(required=False, default=False)
    expected_program_id = serializers.UUIDField(required=False, allow_null=True)


# ADR-1434 §6: the summary record a WORKSPACE row shows a caller who is NOT a member.
# An allowlist, not a denylist, so a field added to the serializer later stays
# member-only until someone decides otherwise — the failure mode ADR-1434 warned of.
# Everything left out is either an aggregate over child data the non-member cannot
# read (task and member counts, percent complete, assignee/key counts), a people
# fact (lead, creator), or the sharing / guest / MCP / rollup posture.
WORKSPACE_NON_MEMBER_PROJECT_FIELDS: frozenset[str] = frozenset(
    {
        "id",
        "server_version",
        "name",
        "description",
        "code",
        "health",
        "visibility",
        "lifecycle",
        "is_archived",
        "start_date",
        "status_date",
        "methodology",
        "effective_methodology",
        "iteration_label",
        "effective_iteration_label",
        # The opaque program uuid is kept (ADR-1434 §4); its name is not — see
        # ``ProjectDetailSerializer.get_program_detail``.
        "program",
        "program_detail",
        # Applies the same rule to itself: null when the name is not the caller's to see.
        "program_name",
        "can_open_program",
        # The caller's own facts about the row.
        "my_role",
        "my_role_label",
        "is_pinned",
        "can_author",
        "can_undo_batch_operations",
        "can_subscribe_live",
        "shows_planning_detail",
        "server_date",
    }
)

WORKSPACE_NON_MEMBER_PROGRAM_FIELDS: frozenset[str] = frozenset(
    {
        "id",
        "server_version",
        "name",
        "description",
        "code",
        "health",
        "visibility",
        "color",
        "target_date",
        "created_at",
        "updated_at",
        "is_closed",
        "closed_at",
        "is_sample",
        "methodology",
        "effective_methodology",
        "iteration_label",
        "my_role",
        "my_role_label",
        "is_pinned",
    }
)


def _is_workspace_non_member_read(context: Mapping[str, Any], instance: Any) -> bool:
    """Whether this row reached the caller only through WORKSPACE visibility.

    True only on a view action that admits WORKSPACE rows (the view's
    ``workspace_visible_actions``) AND when the queryset's ``_my_role`` annotation is
    present and null — i.e. the caller holds no membership. Keyed on the view so a
    serializer reused elsewhere (the program roster's ``ProgramProjectRowSerializer``,
    a create response with no annotation) is never redacted by accident.
    """
    view = context.get("view")
    if getattr(view, "action", None) not in getattr(view, "workspace_visible_actions", ()):
        return False
    return hasattr(instance, "_my_role") and instance._my_role is None


def _program_name_visible(context: Mapping[str, Any], program: Program) -> bool:
    """Whether the caller may see ``program``'s name: it is WORKSPACE, or they belong to it."""
    from trueppm_api.apps.access.models import ProgramMembership
    from trueppm_api.apps.projects.models import Visibility

    if program.visibility == Visibility.WORKSPACE:
        return True
    request = context.get("request")
    user = getattr(request, "user", None)
    if user is None or not user.is_authenticated:
        return False
    return ProgramMembership.objects.filter(program=program, user=user, is_deleted=False).exists()


class ProgramSerializer(EmailVisibilityMixin, serializers.ModelSerializer[Program]):
    """Read/write serializer for Program (ADR-0070).

    ``my_role`` is the requesting user's role on this program — provided here
    so the list endpoint does not require a second per-program call to render
    the role chip. ``project_count`` and ``member_count`` are computed in the
    viewset queryset via annotate() to avoid N+1.
    """

    # Create-only, as on ProjectSerializer (#3430). Rejected on update.
    methodology_is_default = serializers.BooleanField(
        write_only=True,
        required=False,
        help_text=(
            "Create only. `true` says the `methodology` in this request is a default the "
            "client filled in, so it is stored but not recorded as set by the caller."
        ),
    )
    my_role = serializers.SerializerMethodField()
    my_role_label = serializers.SerializerMethodField()
    is_pinned = serializers.SerializerMethodField()
    project_count = serializers.IntegerField(read_only=True, default=0)
    member_count = serializers.IntegerField(read_only=True, default=0)
    # True when the program is bundled demo data (any project is_sample). Backed
    # by the viewset's ``_is_sample`` annotation to avoid an N+1 on list.
    is_sample = serializers.SerializerMethodField()
    retired_key_count = serializers.SerializerMethodField()
    # Demo date drift (#3481, ADR-1175). ``sample_anchor_date`` is the day this
    # sample's relative dates were resolved against; ``sample_days_stale`` is the
    # drift since, as a SERVER fact rather than a client subtraction — the program
    # banner and the per-project indicator both render it, and two components
    # computing it independently is how they end up disagreeing.
    #
    # Both null for a program a person created, and both null for a sample loaded
    # before #3481: those carry no anchor, cannot be shifted, and the banner tells
    # the user to reload rather than offering an action the server would refuse.
    sample_anchor_date = serializers.DateField(read_only=True, allow_null=True)
    sample_days_stale = serializers.IntegerField(read_only=True, allow_null=True)
    # Read-only nested user payload so the General settings page can render
    # the lead's name + initials without a second per-program user fetch.
    # Null when ``lead`` is unset. The write side stays on the plain ``lead``
    # UUID field — ``lead_detail`` is response-only. ``allow_null`` so the schema
    # declares the nested object nullable — emitted as ``null`` when ``lead`` is
    # unset (#2127).
    lead_detail = _UserSummarySerializer(source="lead", read_only=True, allow_null=True)
    # Read-only label the program inherits when its own override is cleared — the
    # workspace default (ADR-0116, #1106). Drives the settings "Inherit (X)" copy.
    inherited_iteration_label = serializers.SerializerMethodField()
    # Server-resolved planning methodology (ADR-0107, issue 955): program ?? workspace,
    # gated by the workspace override policy. ``inherited_methodology`` is the workspace
    # default the program shows under an active lock or when its own value is ignored.
    effective_methodology = serializers.SerializerMethodField()
    inherited_methodology = serializers.SerializerMethodField()
    methodology_source = SettingSourceField()
    # Server-resolved duration-change percent policy (ADR-0151, #414): program ??
    # workspace. Clients read ``effective_*``; ``inherited_*`` is the workspace value
    # the program shows when its own override is cleared.
    effective_task_duration_change_percent_policy = serializers.SerializerMethodField()
    inherited_task_duration_change_percent_policy = serializers.SerializerMethodField()
    task_duration_change_percent_policy_source = SettingSourceField()
    # Server-resolved estimation scale (ADR-0510, #2027): program ?? workspace.
    # Clients read ``effective_estimation_scale``; ``inherited_estimation_scale`` is the
    # workspace value the program shows when its own override is cleared.
    effective_estimation_scale = serializers.SerializerMethodField()
    inherited_estimation_scale = serializers.SerializerMethodField()
    estimation_scale_source = SettingSourceField()
    # Server-resolved near-critical float threshold, working days (ADR-1381, #4907):
    # program ?? workspace. ``inherited_*`` is the value if the override were cleared.
    effective_near_critical_threshold_days = serializers.SerializerMethodField()
    inherited_near_critical_threshold_days = serializers.SerializerMethodField()
    near_critical_threshold_days_source = SettingSourceField()
    # Server-resolved sprint-picker "Ready only" default (ADR-0758, #2670): program
    # ?? workspace. Clients read ``effective_*``; ``inherited_*`` is the workspace
    # value the program shows when its own override is cleared.
    effective_sprint_picker_ready_only_default = serializers.SerializerMethodField()
    inherited_sprint_picker_ready_only_default = serializers.SerializerMethodField()
    sprint_picker_ready_only_default_source = SettingSourceField()
    # Server-resolved sharing settings (ADR-0135, #978): program override ?? workspace
    # value. Clients read ``effective_*``; ``inherited_*`` is the workspace value the
    # program shows when its own override is cleared (drives the "Inherit (On/Off)" chip).
    effective_public_sharing = serializers.SerializerMethodField()
    inherited_public_sharing = serializers.SerializerMethodField()
    public_sharing_source = SettingSourceField()
    effective_allow_guests = serializers.SerializerMethodField()
    inherited_allow_guests = serializers.SerializerMethodField()
    allow_guests_source = SettingSourceField()
    # Server-resolved Monte Carlo forecast-history config (ADR-0144, #1232): program
    # override ?? workspace value. Clients read the ``effective_mc_history_*`` fields;
    # ``inherited_mc_history_*`` is the workspace value the program shows when its own
    # override is cleared (drives the "Inherit (…)" affordance).
    effective_mc_history_enabled = serializers.SerializerMethodField()
    inherited_mc_history_enabled = serializers.SerializerMethodField()
    mc_history_enabled_source = SettingSourceField()
    effective_mc_history_retention_cap = serializers.SerializerMethodField()
    inherited_mc_history_retention_cap = serializers.SerializerMethodField()
    mc_history_retention_cap_source = SettingSourceField()
    effective_mc_history_attribution_audience = serializers.SerializerMethodField()
    inherited_mc_history_attribution_audience = serializers.SerializerMethodField()
    mc_history_attribution_audience_source = SettingSourceField()
    # Server-resolved attachment policy (ADR-0153, #976): program override ??
    # workspace value. Clients read the ``effective_*`` fields; ``inherited_*`` is
    # the value the program shows when its own override is cleared. The security
    # denylist is already applied to the resolved type list.
    effective_attachments_enabled = serializers.SerializerMethodField()
    inherited_attachments_enabled = serializers.SerializerMethodField()
    attachments_enabled_source = SettingSourceField()
    effective_allowed_attachment_types = serializers.SerializerMethodField()
    inherited_allowed_attachment_types = serializers.SerializerMethodField()
    allowed_attachment_types_source = SettingSourceField()
    # Server-resolved MCP/agent read consent (ADR-0678, #2482). Unlike the settings
    # above, this cascade is RESTRICTIVE-ONLY: effective = workspace AND program AND
    # project, so any scope may deny and none may grant over another's denial.
    # ``effective_mcp_enabled`` deliberately EXCLUDES the instance-wide switch
    # (ADR-0497) so the UI shows the team's own decision as a fact distinct from the
    # operator's — the client renders both rather than collapsing them into one
    # confusing "off". ``inherited_mcp_enabled`` is what this scope would resolve to
    # with its own value cleared to "no opinion" (drives the Inherit affordance).
    effective_mcp_enabled = serializers.SerializerMethodField()
    inherited_mcp_enabled = serializers.SerializerMethodField()
    mcp_enabled_source = SettingSourceField()
    # Server-resolved working calendar (ADR-0441, #1987): program override ?? workspace
    # calendar, or null for the system default (Mon-Fri/8h/UTC). Clients read
    # ``effective_calendar``; ``inherited_calendar`` is the workspace value the program
    # shows when its own override is cleared (drives the "Inherit (X)" copy);
    # ``calendar_source`` names which scope won. The raw ``calendar`` FK is the write path.
    effective_calendar = serializers.SerializerMethodField()
    inherited_calendar = serializers.SerializerMethodField()
    calendar_source = serializers.SerializerMethodField()

    class Meta:
        model = Program
        fields = [
            "id",
            "server_version",
            "name",
            "description",
            "code",
            # How many retired keys the program holds; the key field is read-only
            # at the cap of 10 (ADR-1237). Retrieve only; null on list.
            "retired_key_count",
            "methodology",
            # Read-only server-resolved methodology + the value inherited when the
            # program's own value is ignored (ADR-0107).
            "effective_methodology",
            "inherited_methodology",
            "methodology_source",
            # Duration-change percent policy override (ADR-0151, #414). Nullable: NULL
            # = inherit workspace. Admin+-gated write (program viewset gates at ADMIN).
            "task_duration_change_percent_policy",
            "effective_task_duration_change_percent_policy",
            "inherited_task_duration_change_percent_policy",
            "task_duration_change_percent_policy_source",
            # Estimation-scale override for the program (ADR-0510, #2027). Nullable:
            # NULL = inherit workspace. Admin+-gated write (program update is
            # IsProgramAdmin; ProgramSerializer has no Scheduler field seam — the
            # Scheduler+ affordance is a project-scope decision, ProjectMethodologyPage).
            "estimation_scale",
            "effective_estimation_scale",
            "inherited_estimation_scale",
            "estimation_scale_source",
            # Near-critical float threshold OVERRIDE in working days (ADR-1381, #4907).
            # Nullable: NULL = inherit. Program-Admin-writable (IsProgramAdmin).
            "near_critical_threshold_days",
            "effective_near_critical_threshold_days",
            "inherited_near_critical_threshold_days",
            "near_critical_threshold_days_source",
            # Sprint-picker "Ready only" default override for the program (ADR-0758,
            # #2670). Nullable: NULL = inherit workspace. Admin+-gated write (program
            # update is IsProgramAdmin).
            "sprint_picker_ready_only_default",
            "effective_sprint_picker_ready_only_default",
            "inherited_sprint_picker_ready_only_default",
            "sprint_picker_ready_only_default_source",
            # Iteration-container label override for the program (ADR-0116, #1106).
            # Nullable: NULL = inherit the workspace default.
            "iteration_label",
            "inherited_iteration_label",
            # Sharing overrides (ADR-0135, #978). Nullable: NULL = inherit workspace.
            # Admin+-gated write (program viewset gates update at ADMIN).
            "public_sharing",
            "allow_guests",
            "effective_public_sharing",
            "inherited_public_sharing",
            "public_sharing_source",
            "effective_allow_guests",
            "inherited_allow_guests",
            "allow_guests_source",
            # MC forecast-history overrides (ADR-0144, #1232). Nullable: NULL =
            # inherit workspace. Admin+-gated write (program viewset gates at ADMIN).
            "mc_history_enabled",
            "mc_history_retention_cap",
            "mc_history_attribution_audience",
            "effective_mc_history_enabled",
            "inherited_mc_history_enabled",
            "mc_history_enabled_source",
            "effective_mc_history_retention_cap",
            "inherited_mc_history_retention_cap",
            "mc_history_retention_cap_source",
            "effective_mc_history_attribution_audience",
            "inherited_mc_history_attribution_audience",
            "mc_history_attribution_audience_source",
            # Attachment-policy overrides (ADR-0153, #976). Nullable: NULL = inherit
            # workspace; allowed_attachment_types is tri-state. Admin+-gated write.
            "attachments_enabled",
            "allowed_attachment_types",
            "effective_attachments_enabled",
            "inherited_attachments_enabled",
            "attachments_enabled_source",
            "effective_allowed_attachment_types",
            "inherited_allowed_attachment_types",
            "allowed_attachment_types_source",
            # Team/program MCP read consent (ADR-0678, #2482). Nullable: NULL = "no
            # opinion" (never "yes"), False = closed to agent reads. Admin+-gated
            # write by the allowlist default — deliberately NOT in
            # _SCHEDULER_WRITABLE_FIELDS, so the validate() gate blocks a Scheduler
            # from re-enabling agent reads over the team's Admin decision (T7).
            "mcp_enabled",
            "effective_mcp_enabled",
            "inherited_mcp_enabled",
            "mcp_enabled_source",
            # Program working-calendar override (ADR-0441, #1987). Nullable: NULL =
            # inherit the workspace calendar. Admin+-gated write (program viewset gates
            # update at ADMIN). effective_/inherited_/source are read-only resolved facts.
            "calendar",
            "effective_calendar",
            "inherited_calendar",
            "calendar_source",
            # Risk & cross-project deps policy (#529). Read-only here so the
            # Workspace → Programs bulk matrix (#1283) can show + diff each
            # program's current value; writes stay on the dedicated risk_policy
            # PATCH action and the workspace bulk-fields endpoint. Direct columns,
            # not inheritable — no effective_*/inherited_* pair (default WARN / 3d).
            "risk_slip_propagation",
            "risk_escalation_days",
            # Rollup config (ADR-0169, #527). Read-only here so generic GET
            # consumers (program list, MCP readers) can see which KPIs a program
            # surfaces and how project health aggregates, without a second call
            # (#2025). Writes stay on the dedicated ``/rollup-config/`` action.
            "rollup_enabled_kpis",
            "rollup_aggregation_policy",
            "health",
            # Headline target finish date (#560). Read/write; ADMIN+ to set
            # (the program viewset gates update/partial_update at IsProgramAdmin).
            "target_date",
            "visibility",
            "color",
            "lead",
            "lead_detail",
            "created_by",
            "created_at",
            "updated_at",
            "my_role",
            "my_role_label",
            "is_pinned",
            "project_count",
            "member_count",
            "is_sample",
            # Demo date drift (#3481, ADR-1175) — read-only.
            "sample_anchor_date",
            "sample_days_stale",
            # Lifecycle (#530) — read-only; flipped via /close/ and /reopen/.
            "is_closed",
            "closed_at",
            "closed_by",
            "methodology_is_default",
        ]
        read_only_fields = [
            "id",
            "server_version",
            "lead_detail",
            "created_by",
            "created_at",
            "updated_at",
            "my_role",
            "my_role_label",
            "project_count",
            "member_count",
            "sample_anchor_date",
            "sample_days_stale",
            "effective_methodology",
            "inherited_methodology",
            "effective_task_duration_change_percent_policy",
            "inherited_task_duration_change_percent_policy",
            "effective_estimation_scale",
            "inherited_estimation_scale",
            "effective_near_critical_threshold_days",
            "inherited_near_critical_threshold_days",
            "effective_sprint_picker_ready_only_default",
            "inherited_sprint_picker_ready_only_default",
            "effective_public_sharing",
            "inherited_public_sharing",
            "effective_allow_guests",
            "inherited_allow_guests",
            "effective_mc_history_enabled",
            "inherited_mc_history_enabled",
            "effective_mc_history_retention_cap",
            "inherited_mc_history_retention_cap",
            "effective_mc_history_attribution_audience",
            "inherited_mc_history_attribution_audience",
            "effective_attachments_enabled",
            "inherited_attachments_enabled",
            "effective_allowed_attachment_types",
            "inherited_allowed_attachment_types",
            "effective_mcp_enabled",
            "inherited_mcp_enabled",
            "effective_calendar",
            "inherited_calendar",
            "calendar_source",
            # Risk policy is display-only on this serializer (#1283) — writes go
            # through the dedicated risk_policy action / workspace bulk endpoint.
            "risk_slip_propagation",
            "risk_escalation_days",
            # Rollup config is display-only on this serializer (#2025) — writes go
            # through the dedicated /rollup-config/ action.
            "rollup_enabled_kpis",
            "rollup_aggregation_policy",
            "is_closed",
            "closed_at",
            "closed_by",
        ]
        # See ProjectSerializer: the audience override is null=True (= inherit)
        # but "" must 400 rather than fall through to the restrictive default.
        # allowed_attachment_types is tri-state — allow_empty so a "narrow to none"
        # override (ADR-0153) isn't 400'd as an empty list by DRF's default.
        extra_kwargs = {
            "mc_history_attribution_audience": {"allow_blank": False},
            "allowed_attachment_types": {"allow_empty": True},
            "methodology": {
                "help_text": "Planning methodology preset. " + METHODOLOGY_ADVISORY_NOTE
            },
        }

    def get_is_pinned(self, obj: Program) -> bool:
        """Whether the requesting user has pinned this program (#2390, ADR-0627).

        Same privacy contract as ``ProjectSerializer.get_is_pinned``: bound
        positionally to ``request.user`` via the viewset annotation, so it can
        answer "did I pin it" and never "who pinned it".
        """
        return bool(getattr(obj, "is_pinned", False))

    def get_my_role(self, obj: Program) -> int | None:
        # The viewset attaches ``_my_role`` to each instance (annotated on the
        # queryset). Falls back to None if absent (e.g. when serializing a
        # freshly-created instance before re-fetch — but the viewset re-fetches
        # via the queryset in those paths, so this branch is defensive only).
        return getattr(obj, "_my_role", None)

    def get_is_sample(self, obj: Program) -> bool:
        # Backed by the viewset's ``_is_sample`` annotation (Exists over
        # is_sample projects); defensive False when the annotation is absent.
        return bool(getattr(obj, "_is_sample", False))

    @extend_schema_field(serializers.IntegerField(allow_null=True))
    def get_retired_key_count(self, obj: Program) -> int | None:
        """Retired keys this program holds (ADR-1237 threat model: cap of 10).

        Backed by the viewset's retrieve-only ``_retired_key_count`` annotation;
        ``None`` on list and on any path that did not annotate, so a list never
        pays a per-row count.
        """
        return getattr(obj, "_retired_key_count", None)

    def validate_code(self, value: str) -> str:
        """The program key (ADR-1237 §2): a slug, ≤40, unique case-insensitively.

        Input is lowercased. An unchanged value passes as stored, so a pre-0.4
        program code that is not slug-shaped is grandfathered.
        """
        return _validate_key_field(self, value, "program")

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        """Refuse the create-only ``methodology_is_default`` on an update."""
        attrs = super().validate(attrs)
        if self.instance is not None and attrs.pop("methodology_is_default", False):
            raise serializers.ValidationError(
                {"methodology_is_default": "This field is only accepted when creating a program."}
            )
        return attrs

    def update(self, instance: Program, validated_data: dict[str, Any]) -> Program:
        """Route a ``code`` change through ``assign_key`` (ADR-1237 §3)."""
        with transaction.atomic(savepoint=False):
            relock_for_write(self)
            instance.methodology_supplied = "methodology" in validated_data
            _assign_key_on_update(self, instance, validated_data)
            return super().update(instance, validated_data)

    def validate_iteration_label(self, value: str | None) -> str | None:
        """Strip the program override, or clear it to inherit the workspace (ADR-0116).

        ``None`` clears the override (inherit); a non-null empty/whitespace string is
        rejected — "inherit" already has an explicit representation (null).
        """
        if value is None:
            return None
        stripped = value.strip()
        if not stripped:
            raise serializers.ValidationError(
                "Enter a label for the iteration container, or clear it to inherit "
                "the workspace default."
            )
        return stripped

    def get_inherited_iteration_label(self, obj: Program) -> str:
        """Workspace default — what the program inherits when its override is NULL."""
        from .iteration_label import DEFAULT_ITERATION_LABEL

        ws = self._sharing_workspace()
        return ws.iteration_label or DEFAULT_ITERATION_LABEL

    def validate_methodology(self, value: str) -> str:
        """Reject a methodology override while a workspace enforcement lock is active.

        ADR-0107 §4 — mirrors ``ProjectSerializer.validate_methodology``. OSS
        registers no enforcement provider, so the lock is never active and the
        override is allowed; the 403 only fires under Enterprise-active ENFORCE (or
        the INHERIT backstop for a direct API write).
        """
        from rest_framework.exceptions import PermissionDenied

        from .methodology import methodology_override_locked

        instance = self.instance
        if instance is not None and value == instance.methodology:
            return value
        if methodology_override_locked(self._sharing_workspace()):
            raise PermissionDenied(
                "This workspace's methodology policy locks the delivery model to the "
                "workspace default — it can't be overridden per program."
            )
        return value

    def get_effective_methodology(self, obj: Program) -> str:
        """Resolved methodology preset: own override, else the inherited value.

        Advisory presentation preset, not a constraint: it sets which surfaces clients
        show by default and does not restrict which resources can be created (for
        example, sprints can still be created on a WATERFALL project), although a
        workspace methodology policy can lock the value itself. Do not treat it as the
        gate for what an integration or agent may do.
        """
        from .methodology import resolve_effective_methodology

        return resolve_effective_methodology(obj, workspace=self._sharing_workspace())

    def get_inherited_methodology(self, obj: Program) -> str:
        from .methodology import resolve_inherited_methodology

        return resolve_inherited_methodology(obj, workspace=self._sharing_workspace())

    def validate_calendar(self, value: Calendar | None) -> Calendar | None:
        """Reject a program calendar override while a workspace lock is active (ADR-0441).

        Mirrors ``ProjectSerializer.validate_calendar``. OSS registers no enforcement
        provider, so the lock is never active and the override is allowed; the 403 only
        fires under Enterprise-active ENFORCE (or the INHERIT backstop for a direct API
        write). Re-sending the current value is a harmless no-op.
        """
        from rest_framework.exceptions import PermissionDenied

        from .calendar_settings import calendar_override_locked

        instance = self.instance
        current_id = instance.calendar_id if instance is not None else None
        if instance is not None and (value.id if value else None) == current_id:
            return value
        if calendar_override_locked(self._sharing_workspace()):
            raise PermissionDenied(
                "This workspace's calendar policy locks the working calendar to the "
                "workspace default — it can't be overridden per program."
            )
        return value

    @extend_schema_field(EffectiveCalendarSerializer(allow_null=True))
    def get_effective_calendar(self, obj: Program) -> dict[str, Any] | None:
        """The resolved base calendar this program schedules against (ADR-0441).

        ``None`` means the system default (program and workspace both unset). Uses the
        cached workspace singleton so a program list resolves it once, not per row.
        """
        from .calendar_settings import resolve_effective_base_calendar

        cal = resolve_effective_base_calendar(obj, workspace=self._sharing_workspace())
        if cal is None:
            return None
        return EffectiveCalendarSerializer(cal, context=self.context).data

    @extend_schema_field(EffectiveCalendarSerializer(allow_null=True))
    def get_inherited_calendar(self, obj: Program) -> dict[str, Any] | None:
        """The workspace calendar the program inherits when its override is cleared."""
        from .calendar_settings import resolve_inherited_base_calendar

        cal = resolve_inherited_base_calendar(obj, workspace=self._sharing_workspace())
        if cal is None:
            return None
        return EffectiveCalendarSerializer(cal, context=self.context).data

    def get_calendar_source(self, obj: Program) -> str:
        """Which scope supplied ``effective_calendar`` (program/workspace/system)."""
        from .calendar_settings import resolve_calendar_source

        return resolve_calendar_source(obj, workspace=self._sharing_workspace())

    def get_effective_task_duration_change_percent_policy(self, obj: Program) -> str:
        from .task_duration_settings import resolve_effective_duration_policy

        return resolve_effective_duration_policy(obj, workspace=self._sharing_workspace())

    def get_inherited_task_duration_change_percent_policy(self, obj: Program) -> str:
        from .task_duration_settings import resolve_inherited_duration_policy

        return resolve_inherited_duration_policy(obj, workspace=self._sharing_workspace())

    def get_effective_estimation_scale(self, obj: Program) -> str:
        from .estimation_scale import resolve_effective_estimation_scale

        return resolve_effective_estimation_scale(obj, workspace=self._sharing_workspace())

    def get_inherited_estimation_scale(self, obj: Program) -> str:
        from .estimation_scale import resolve_inherited_estimation_scale

        return resolve_inherited_estimation_scale(obj, workspace=self._sharing_workspace())

    def get_effective_near_critical_threshold_days(self, obj: Program) -> int:
        from .near_critical_threshold import resolve_effective_near_critical_threshold

        return resolve_effective_near_critical_threshold(obj, workspace=self._sharing_workspace())

    def get_inherited_near_critical_threshold_days(self, obj: Program) -> int:
        from .near_critical_threshold import resolve_inherited_near_critical_threshold

        return resolve_inherited_near_critical_threshold(obj, workspace=self._sharing_workspace())

    def get_effective_sprint_picker_ready_only_default(self, obj: Program) -> bool:
        from .sprint_picker_settings import resolve_effective_sprint_picker_ready_only

        return resolve_effective_sprint_picker_ready_only(obj, workspace=self._sharing_workspace())

    def get_inherited_sprint_picker_ready_only_default(self, obj: Program) -> bool:
        from .sprint_picker_settings import resolve_inherited_sprint_picker_ready_only

        return resolve_inherited_sprint_picker_ready_only(obj, workspace=self._sharing_workspace())

    def settings_workspace(self) -> Workspace:
        """The cached workspace, for ``SettingSourceField``."""
        return self._sharing_workspace()

    def _sharing_workspace(self) -> Workspace:
        """Load the Workspace singleton once per serializer instance so a list of
        N programs resolves its inherited label + sharing settings (ADR-0135) with
        a single Workspace query, not N."""
        ws = getattr(self, "_ws_cache", None)
        if ws is None:
            from django.db.models import prefetch_related_objects

            from trueppm_api.apps.workspace.models import Workspace

            ws = Workspace.load()
            # Warm the workspace calendar's exceptions once (ADR-0441): a program that
            # inherits its base calendar from the workspace reads
            # effective_calendar.holiday_count off this shared instance, so without the
            # prefetch every such row in a list would re-query the exceptions (N+1).
            if ws.calendar is not None:
                prefetch_related_objects([ws.calendar], "exceptions")
            self._ws_cache = ws
        return ws

    def get_effective_public_sharing(self, obj: Program) -> bool:
        from .sharing_settings import resolve_effective_sharing

        return resolve_effective_sharing(obj, "public_sharing", workspace=self._sharing_workspace())

    def get_inherited_public_sharing(self, obj: Program) -> bool:
        from .sharing_settings import resolve_inherited_sharing

        return resolve_inherited_sharing(obj, "public_sharing", workspace=self._sharing_workspace())

    def get_effective_allow_guests(self, obj: Program) -> bool:
        from .sharing_settings import resolve_effective_sharing

        return resolve_effective_sharing(obj, "allow_guests", workspace=self._sharing_workspace())

    def get_inherited_allow_guests(self, obj: Program) -> bool:
        from .sharing_settings import resolve_inherited_sharing

        return resolve_inherited_sharing(obj, "allow_guests", workspace=self._sharing_workspace())

    def get_effective_attachments_enabled(self, obj: Program) -> bool:
        from .attachment_policy import resolve_attachments_enabled

        return resolve_attachments_enabled(obj, workspace=self._sharing_workspace())

    def get_inherited_attachments_enabled(self, obj: Program) -> bool:
        from .attachment_policy import resolve_inherited_attachments_enabled

        return resolve_inherited_attachments_enabled(obj, workspace=self._sharing_workspace())

    def get_effective_mcp_enabled(self, obj: Program) -> bool:
        """Whether agents may read this program, per the cascade (ADR-0678, #2482).

        ``include_instance=False`` for the same reason as the project serializer: the
        operator's instance switch is shown as its own fact, not folded into the
        program's decision.
        """
        from .mcp_settings import resolve_mcp_enabled

        return resolve_mcp_enabled(obj, workspace=self._sharing_workspace(), include_instance=False)

    def get_inherited_mcp_enabled(self, obj: Program) -> bool:
        from .mcp_settings import resolve_inherited_mcp_enabled

        return resolve_inherited_mcp_enabled(obj, workspace=self._sharing_workspace())

    def get_effective_allowed_attachment_types(self, obj: Program) -> list[str]:
        from .attachment_policy import resolve_effective_attachment_types

        return resolve_effective_attachment_types(obj, workspace=self._sharing_workspace())

    def get_inherited_allowed_attachment_types(self, obj: Program) -> list[str]:
        from .attachment_policy import resolve_inherited_attachment_types

        return resolve_inherited_attachment_types(obj, workspace=self._sharing_workspace())

    def validate_allowed_attachment_types(self, value: list[str] | None) -> list[str] | None:
        """Normalize + reject security-denied types on the program override (ADR-0153).

        ``None`` = inherit (unchanged); ``[]`` = explicit empty override. Mirrors the
        Workspace root validator so a denied type can't be stored on a child scope.
        """
        if value is None:
            return None
        from .attachment_policy import DeniedAttachmentType, clean_attachment_type_list

        try:
            return clean_attachment_type_list(value)
        except DeniedAttachmentType as exc:
            raise serializers.ValidationError(
                f"{exc.args[0]!r} is blocked for security and cannot be allowed."
            ) from exc

    def get_effective_mc_history_enabled(self, obj: Program) -> bool:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            resolve_effective_mc_history,
        )

        # The resolver is key-agnostic (returns bool/int/str by key), so it is typed
        # Any; cast to the concrete type this field declares.
        return cast(
            bool,
            resolve_effective_mc_history(
                obj, "mc_history_enabled", workspace=self._sharing_workspace()
            ),
        )

    def get_inherited_mc_history_enabled(self, obj: Program) -> bool:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            resolve_inherited_mc_history,
        )

        return cast(
            bool,
            resolve_inherited_mc_history(
                obj, "mc_history_enabled", workspace=self._sharing_workspace()
            ),
        )

    def get_effective_mc_history_retention_cap(self, obj: Program) -> int:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            resolve_effective_mc_history,
        )

        return cast(
            int,
            resolve_effective_mc_history(
                obj, "mc_history_retention_cap", workspace=self._sharing_workspace()
            ),
        )

    def get_inherited_mc_history_retention_cap(self, obj: Program) -> int:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            resolve_inherited_mc_history,
        )

        return cast(
            int,
            resolve_inherited_mc_history(
                obj, "mc_history_retention_cap", workspace=self._sharing_workspace()
            ),
        )

    def get_effective_mc_history_attribution_audience(self, obj: Program) -> str:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            resolve_effective_mc_history,
        )

        return cast(
            str,
            resolve_effective_mc_history(
                obj, "mc_history_attribution_audience", workspace=self._sharing_workspace()
            ),
        )

    def get_inherited_mc_history_attribution_audience(self, obj: Program) -> str:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            resolve_inherited_mc_history,
        )

        return cast(
            str,
            resolve_inherited_mc_history(
                obj, "mc_history_attribution_audience", workspace=self._sharing_workspace()
            ),
        )

    def get_fields(self) -> dict[str, Any]:
        """Give a ``lead`` pk naming no account ``validate_lead``'s own refusal (#5003).

        Without this a nonexistent pk answers ``object does not exist`` while a real
        non-member answers "must be a member", which tells the caller the account
        exists. The wording differs between create and update, as the refusal does.
        """
        fields = super().get_fields()
        lead = fields.get("lead")
        if isinstance(lead, serializers.PrimaryKeyRelatedField):
            lead.error_messages["does_not_exist"] = (
                _PROGRAM_LEAD_CREATE_REFUSAL if self.instance is None else _PROGRAM_LEAD_REFUSAL
            )
        return fields

    def validate_lead(self, value: Any) -> Any:
        """Lead must hold an active ProgramMembership on this program.

        On create the program does not yet exist, so no ProgramMembership rows
        exist to query. The only member the create transaction *will* produce is
        the creator, inserted as OWNER by ``access.services.create_program`` in the
        same atomic transaction as the Program. The membership invariant therefore
        still holds if — and only if — the requested lead is the creator; any other
        user is not (yet) a member and is rejected. This lets a PM start a program
        with themselves as lead in one save (#2025) without weakening the rule.

        On partial_update the instance is set and we enforce the membership against
        the persisted rows. Unsetting (lead=None) is always permitted.
        """
        if value is None:
            return value
        instance = getattr(self, "instance", None)
        if instance is None:
            # Create path — the only future member is the creator (OWNER).
            request = self.context.get("request")
            creator = getattr(request, "user", None)
            if creator is not None and value == creator:
                return value
            raise serializers.ValidationError(_PROGRAM_LEAD_CREATE_REFUSAL)
        # Lazy import avoids a circular dep — access imports from projects.
        from trueppm_api.apps.access.models import ProgramMembership

        # ``user__is_active=True`` (#4575): a deactivated user whose
        # membership row was never removed must be refused identically to a
        # non-member, not assignable as lead on an account nobody can log
        # into — mirrors the filter added to ``transfer_program_sponsorship``.
        has_membership = ProgramMembership.objects.filter(
            program=instance,
            user=value,
            user__is_active=True,
            is_deleted=False,
        ).exists()
        if not has_membership:
            raise serializers.ValidationError(_PROGRAM_LEAD_REFUSAL)
        return value

    def validate_color(self, value: str | None) -> str | None:
        """Normalize the accent color to a #RRGGBB hex or null (#698).

        Empty string collapses to null so the model's "unset" semantics hold
        regardless of whether the client sends ``""`` or omits the field —
        mirrors ``PhaseSerializer.validate_color``.
        """
        if not value:
            return None
        if not _HEX_COLOR_RE.fullmatch(value):
            raise serializers.ValidationError("color must be a #RRGGBB hex string or null.")
        return value

    def _roster_scope(self, instance: Program) -> str:
        return f"program:{instance.pk}"

    def _is_roster_admin(self, request: Any, instance: Program) -> bool:
        if hasattr(instance, "_my_role"):
            role = instance._my_role
        else:
            from trueppm_api.apps.access.permissions import _program_membership_role

            role = _program_membership_role(request, instance.pk)
        return role is not None and role >= Role.ADMIN

    def to_representation(self, instance: Program) -> dict[str, Any]:
        """Summary record only for a non-member reading a WORKSPACE program (ADR-1434 §6)."""
        data: dict[str, Any] = super().to_representation(instance)
        _fill_lead_email(self, data, instance)
        if _is_workspace_non_member_read(self.context, instance):
            return {k: v for k, v in data.items() if k in WORKSPACE_NON_MEMBER_PROGRAM_FIELDS}
        return data

    def get_my_role_label(self, obj: Program) -> str | None:
        """Human role label in *program* context (#1794).

        The shared ``Role`` enum labels are project-scoped — OWNER reads
        "Project Admin" and ADMIN reads "Project Manager", which is wrong on a
        program card (users read "I'm an admin of some project" rather than
        "my role on this program"). ``access.models.program_role_label`` remaps
        every role the enum defines to its program-appropriate wording; the
        project-side ``Role.label`` values are deliberately left untouched so
        project surfaces keep reading "Project Admin"/"Project Manager".
        """
        # Same helper as ``ProgramMembershipReadSerializer.get_role_label``, so
        # this card and the members list can no longer name one membership two
        # different things (#3503).
        #
        # ``None`` covers both "no membership" and an ordinal the enum does not
        # define — the unnamed-ordinal guard from #3419, where a bare ``Role(350)``
        # raises ``ValueError`` for an Enterprise band role and 500s the response.
        return program_role_label(getattr(obj, "_my_role", None))


class ProgramRollupConfigSerializer(_RelockOnUpdateMixin, serializers.ModelSerializer[Program]):
    """GET/PATCH payload for ``/api/v1/programs/{id}/rollup-config/`` (ADR-0169).

    Both writable fields are partial-updatable. ``enabled_kpis`` is validated
    against the closed ``RollupKpi`` enum — unknown identifiers raise 400 rather
    than being silently dropped, which would leave the UI and the server in
    different states.

    ``unavailable_kpis`` is read-only and publishes which enum members cannot
    produce a value yet, so the picker can disable them instead of offering a
    switch that does nothing (#2404). It is deliberately *not* enforced on write:
    a program whose stored ``enabled_kpis`` already contains a deferred KPI must
    keep round-tripping its own config (the client PATCHes the whole array when
    toggling any other KPI), so rejecting those values here would turn a stale
    config into a hard 400 on an unrelated edit. The rollup itself already
    degrades cleanly, returning ``{"available": false, "reason": ...}``.
    """

    # Hard caps on shape (security M1): list length is bounded by the closed
    # ``RollupKpi`` enum, and each child string is bounded by the longest
    # identifier with a small slack. Without these, a caller could push a
    # multi-megabyte list of strings — they would all be rejected by
    # ``validate_enabled_kpis`` as unknown, but the validator would still
    # interpolate them into an error string and burn a worker.
    enabled_kpis = serializers.ListField(
        child=serializers.CharField(max_length=64),
        source="rollup_enabled_kpis",
        max_length=64,
    )
    aggregation_policy = serializers.ChoiceField(
        source="rollup_aggregation_policy",
        choices=[],  # populated in __init__ to avoid import-cycle at class build
    )
    unavailable_kpis = serializers.SerializerMethodField()

    class Meta:
        model = Program
        fields = ["enabled_kpis", "aggregation_policy", "unavailable_kpis"]

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        from trueppm_api.apps.projects.models import AggregationPolicy

        self.fields["aggregation_policy"].choices = AggregationPolicy.choices  # type: ignore[attr-defined]

    @extend_schema_field(
        {
            "type": "object",
            "additionalProperties": {"type": "string"},
            "description": (
                "KPI identifier → stable machine reason it has no backing source. "
                "Same reason strings the /rollup/ response returns for a deferred "
                "KPI. Empty since every KPI has a source (p80_completion computes "
                "from #4779)."
            ),
        }
    )
    def get_unavailable_kpis(self, obj: Program) -> dict[str, str]:
        """KPI → reason for every enum member with no backing data source yet.

        Program-independent today (the gaps are missing subsystems, not missing
        per-program data), but exposed per-program so it can become conditional
        later without a breaking client change.
        """
        from trueppm_api.apps.projects.program_rollup import DEFERRED_KPI_REASONS

        return dict(DEFERRED_KPI_REASONS)

    def validate_enabled_kpis(self, value: list[str]) -> list[str]:
        from trueppm_api.apps.projects.models import RollupKpi

        valid = {choice.value for choice in RollupKpi}
        unknown = [v for v in value if v not in valid]
        if unknown:
            # Cap the echo at the first few (security L1) so an attacker
            # cannot blow up an error message by sending many bad values —
            # the ``max_length=64`` on the ListField already bounds this, but
            # belt-and-braces.
            preview = ", ".join(sorted(unknown)[:5])
            suffix = f" (+{len(unknown) - 5} more)" if len(unknown) > 5 else ""
            raise serializers.ValidationError(
                f"Unknown KPI identifier(s): {preview}{suffix}. "
                f"Expected one of: {', '.join(sorted(valid))}."
            )
        # De-duplicate while preserving caller order so repeated PATCHes don't
        # accumulate duplicates in the JSONB column.
        seen: set[str] = set()
        deduped: list[str] = []
        for kpi in value:
            if kpi not in seen:
                seen.add(kpi)
                deduped.append(kpi)
        return deduped


class ProgramRollupPercentileSerializer(serializers.Serializer[dict[str, Any]]):
    """One program forecast percentile (#2408): the latest of it across the projects' runs.

    Not a joint probability (ADR-0088 amendment 2026-11-27): each project's percentile
    is its own marginal, and the latest of them is a lower bound on the program's.
    """

    value = serializers.DateField(
        read_only=True,
        allow_null=True,
        help_text=(
            "The latest of this percentile among the contributing projects' newest "
            "Monte Carlo results; null when none carries it."
        ),
    )
    driver_project_id = serializers.UUIDField(
        read_only=True,
        allow_null=True,
        help_text="The project whose percentile is the latest; null when value is null.",
    )
    projects_without = serializers.IntegerField(
        read_only=True,
        help_text=(
            "Contributing projects this percentile leaves out: no forecast, or a newest "
            "result that carries no value for this percentile."
        ),
    )
    projects_without_ids = serializers.ListField(
        child=serializers.UUIDField(),
        read_only=True,
        help_text="Which projects projects_without counts.",
    )


class ProgramRollupPercentilesSerializer(serializers.Serializer[dict[str, Any]]):
    """The program forecast range: P50, P80 and P95 by the same reducer (#2408)."""

    p50 = ProgramRollupPercentileSerializer(read_only=True)
    p80 = ProgramRollupPercentileSerializer(read_only=True)
    p95 = ProgramRollupPercentileSerializer(read_only=True)


class ProgramRollupKpiEntrySerializer(serializers.Serializer[dict[str, Any]]):
    """One entry of the ``kpis`` map in :func:`compute_program_rollup` (ADR-0088, #3652).

    Shape depends on ``available``: an available KPI carries ``value`` (and
    ``unit`` for the day variances, the cost KPIs and ``p80_completion``); an
    unavailable one carries ``reason`` instead. An available KPI whose value is
    null or ``unknown`` carries a ``reason`` too (rule 119, ADR-1314). The extra
    fields are ``required=False`` because only some are present on a given entry —
    declaring them keeps the schema a real object (unlike the ``{"type": "object"}``
    this replaces) without inventing values a branch never sends.
    """

    available = serializers.BooleanField(read_only=True)
    value = serializers.JSONField(read_only=True, required=False, allow_null=True)
    unit = serializers.CharField(
        read_only=True,
        required=False,
        help_text=(
            "calendar_days for the two day-variance KPIs; the workspace ISO-4217 "
            "currency code for cost_variance (whose value is a decimal string); "
            "ratio for budget_utilization (1.0 = whole budget spent); date for "
            "p80_completion (whose value is an ISO-8601 date)."
        ),
    )
    reason = serializers.CharField(
        read_only=True,
        required=False,
        help_text=(
            "Why the KPI has no value. On an unavailable entry (available false): "
            "no_budget (a contributing project has no budget), missing_rates "
            "(someone in scope has no rate), no_planned_duration (cost_variance only: "
            "no contributing project's leaf work plans any days, so no project has an "
            "earned value; ADR-1447), or cost_restricted (the caller is not "
            "program Admin+ and project Admin+ on every contributing project, so "
            "may not see cost; ADR-1324). On an available entry whose value is null "
            "or unknown (rule 119, ADR-1314): no_projects (no contributing project), "
            "no_planned_work (schedule_health: no project has work planned by today), "
            "no_milestones (milestone_health), no_baseline (the day variances: no "
            "project has an active baseline with dates), no_completed_work "
            "(schedule_variance: no baselined task is complete yet), or no_forecast "
            "(p80_completion: no project has a Monte Carlo forecast with a P80)."
        ),
    )
    # open_risks detail (#4246): counts only, never a risk row.
    unowned_count = serializers.IntegerField(
        read_only=True,
        required=False,
        help_text="open_risks only: of the counted risks, those with no owner.",
    )
    overdue_count = serializers.IntegerField(
        read_only=True,
        required=False,
        help_text=(
            "open_risks only: of the counted risks, those mitigating with a mitigation "
            "due date before their project's today."
        ),
    )
    # Cost-KPI detail (ADR-1324 §3) — present on cost_variance / budget_utilization
    # whenever the caller may see cost, so a reason names how much is missing.
    projects_without_budget = serializers.IntegerField(read_only=True, required=False)
    projects_without_budget_ids = serializers.ListField(
        child=serializers.UUIDField(),
        read_only=True,
        required=False,
        help_text="Which projects projects_without_budget counts (cost-gated callers only).",
    )
    missing_rate_count = serializers.IntegerField(read_only=True, required=False)
    projects_without_planned_duration = serializers.IntegerField(
        read_only=True,
        required=False,
        help_text=(
            "Contributing projects whose leaf work plans 0 days (not yet scheduled), so "
            "they have no earned value. cost_variance leaves them out of its total and "
            "is unavailable (no_planned_duration) only when every project is one of them."
        ),
    )
    # p80_completion detail (ADR-1314 amendment, #4779).
    as_of = serializers.DateTimeField(
        read_only=True,
        required=False,
        allow_null=True,
        help_text=(
            "p80_completion only: the oldest last_run_at among the project forecasts "
            "it read, so the figure is dated by its stalest input; null with no value."
        ),
    )
    driver_project_id = serializers.UUIDField(
        read_only=True,
        required=False,
        allow_null=True,
        help_text="p80_completion only: the project whose P80 is the program's latest.",
    )
    projects_without_forecast = serializers.IntegerField(
        read_only=True,
        required=False,
        help_text=(
            "p80_completion only: contributing projects with no forecast carrying a "
            "P80. They are left out of the value, which is then the latest P80 of the "
            "projects that have one."
        ),
    )
    projects_without_forecast_ids = serializers.ListField(
        child=serializers.UUIDField(),
        read_only=True,
        required=False,
        help_text=(
            "p80_completion only: which contributing projects projects_without_forecast "
            "counts, so a client can name the project the program P80 leaves out (#4799)."
        ),
    )
    projects_with_stale_forecast = serializers.IntegerField(
        read_only=True,
        required=False,
        help_text=(
            "p80_completion only: contributing forecasts the value read that no longer "
            "describe their project's plan (forecast_staleness aged, project_changed or "
            "engine_superseded, the classification monte-carlo/latest/ ships). They stay "
            "in the value; the count lets a client say it rests on out-of-date forecasts."
        ),
    )
    projects_with_stale_forecast_ids = serializers.ListField(
        child=serializers.UUIDField(),
        read_only=True,
        required=False,
        help_text=(
            "p80_completion only: which projects projects_with_stale_forecast counts, so a "
            "client can name the forecasts to rerun."
        ),
    )
    projects_ignoring_external_links = serializers.IntegerField(
        read_only=True,
        required=False,
        help_text=(
            "p80_completion only: contributing forecasts computed before a forecast waited "
            "for accepted dependencies from other projects, on a project that has one. "
            "They can be too early, so above zero the value is not a lower bound for the "
            "program. Rerunning them clears it."
        ),
    )
    projects_ignoring_external_links_ids = serializers.ListField(
        child=serializers.UUIDField(),
        read_only=True,
        required=False,
        help_text="p80_completion only: which projects projects_ignoring_external_links counts.",
    )
    percentiles = ProgramRollupPercentilesSerializer(
        read_only=True,
        required=False,
        help_text=(
            "p80_completion only: the program P50, P80 and P95, each the latest of that "
            "percentile across the projects' newest results, with its own driver and "
            "left-out projects. None is a joint probability (latest of per-project "
            "marginals); p80 repeats value."
        ),
    )


class ProgramRollupLatestUpdateSerializer(serializers.Serializer[dict[str, Any]]):
    """A project's latest posted status update, as a program overview row shows it (#4799)."""

    id = serializers.UUIDField(read_only=True)
    seq = serializers.IntegerField(read_only=True)
    rag = serializers.ChoiceField(choices=StatusUpdateRag.choices, read_only=True)
    computed_health = serializers.CharField(
        read_only=True, help_text="The derived health band frozen when the update was posted."
    )
    first_line = serializers.CharField(
        read_only=True, help_text="The narrative's first line; empty when it has none."
    )
    author_name = serializers.CharField(read_only=True, allow_null=True)
    posted_at = serializers.DateTimeField(read_only=True)


class ProgramRollupProjectRowSerializer(serializers.Serializer[dict[str, Any]]):
    """One row of the rollup's ``projects`` list (#4799). See ``program_project_rows``."""

    id = serializers.UUIDField(read_only=True)
    name = serializers.CharField(read_only=True)
    code = serializers.CharField(
        required=False,
        allow_blank=True,
        help_text=(
            "The project key, such as PLAT. Blank when the project has none or "
            "`accessible` is false."
        ),
    )
    accessible = serializers.BooleanField(
        read_only=True,
        help_text=(
            "Whether the caller is a member of this project. When false every other "
            "figure on the row is null: program roles do not cascade to projects."
        ),
    )
    schedule_health = serializers.ChoiceField(
        choices=["on_track", "at_risk", "critical", "unknown"],
        read_only=True,
        allow_null=True,
        help_text=METRIC_DEFINITIONS["rollup.schedule_health"],
    )
    spi = serializers.FloatField(
        read_only=True,
        allow_null=True,
        help_text=(
            "The SPI proxy ratio schedule_health was banded from. Null when no work is "
            "planned by today, or the caller is not a member of the project."
        ),
    )
    spi_basis = serializers.ChoiceField(
        choices=["baseline", "no_baseline"],
        read_only=True,
        allow_null=True,
        help_text=(
            "What spi measures against: the active baseline (planned-value style, may "
            "exceed 1.0), or, with no usable baseline, tasks the current schedule has "
            "finishing by today. Null when spi is null."
        ),
    )
    p50 = serializers.DateField(read_only=True, allow_null=True)
    p80 = serializers.DateField(read_only=True, allow_null=True)
    forecast_as_of = serializers.DateTimeField(read_only=True, allow_null=True)
    commitment_date = serializers.DateField(read_only=True, allow_null=True)
    p80_delta_vs_commitment_days = serializers.IntegerField(
        read_only=True,
        allow_null=True,
        help_text=METRIC_DEFINITIONS["p80_delta_vs_commitment_days"],
    )
    p80_delta_vs_commitment_reason = serializers.ChoiceField(
        choices=["no_commitment", "no_forecast"], read_only=True, allow_null=True
    )
    at_risk_count = serializers.IntegerField(
        read_only=True,
        allow_null=True,
        help_text=METRIC_DEFINITIONS["at_risk_count"]
        + " Null when the caller is not a member of the project.",
    )
    lead_name = serializers.CharField(read_only=True, allow_null=True)
    latest_update = ProgramRollupLatestUpdateSerializer(read_only=True, allow_null=True)


class ProgramRollupDefinitionsSerializer(serializers.Serializer[dict[str, str]]):
    """The rollup's ``definitions`` map (ADR-1314 amendment, #4779).

    ``program_health`` is always defined; each KPI key is present only while that
    KPI is enabled, which is why those fields are not required. Typed rather than a
    free-form object so the e2e schema guard and generated clients know the keys.
    """

    program_health = serializers.CharField(
        read_only=True, help_text=METRIC_DEFINITIONS["program_health"]
    )
    health_band = serializers.CharField(
        read_only=True, help_text=METRIC_DEFINITIONS["rollup.health_band"]
    )

    schedule_variance = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.schedule_variance"]
    )
    cost_variance = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.cost_variance"]
    )
    budget_utilization = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.budget_utilization"]
    )
    schedule_health = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.schedule_health"]
    )
    critical_tasks = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.critical_tasks"]
    )
    at_risk_tasks = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.at_risk_tasks"]
    )
    baseline_variance = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.baseline_variance"]
    )
    milestone_health = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.milestone_health"]
    )
    risk_score = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.risk_score"]
    )
    p80_completion = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.p80_completion"]
    )
    open_risks = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.open_risks"]
    )
    p50_completion = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.p50_completion"]
    )
    p95_completion = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.p95_completion"]
    )
    projects = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.project_row"]
    )
    projects_on_track = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.projects_on_track"]
    )
    open_risk_count = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.open_risk_count"]
    )
    cross_project_link_count = serializers.CharField(
        read_only=True,
        required=False,
        help_text=METRIC_DEFINITIONS["rollup.cross_project_link_count"],
    )
    slipping_cross_project_link_count = serializers.CharField(
        read_only=True,
        required=False,
        help_text=METRIC_DEFINITIONS["rollup.slipping_cross_project_link_count"],
    )
    critical_project = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.critical_project"]
    )
    next_milestone = serializers.CharField(
        read_only=True, required=False, help_text=METRIC_DEFINITIONS["rollup.next_milestone"]
    )


class ProgramRollupSummarySerializer(serializers.Serializer[dict[str, Any]]):
    """Supporting-tile counts on the program rollup (#4799). One program only."""

    projects_in_scope_count = serializers.IntegerField(
        read_only=True,
        help_text=(
            "Projects the caller is a member of: the set every count below is over, and "
            "the denominator of projects_on_track."
        ),
    )
    projects_on_track = serializers.IntegerField(
        read_only=True,
        help_text="Projects whose schedule health band is on_track, of projects_in_scope_count.",
    )
    open_risk_count = serializers.IntegerField(
        read_only=True,
        help_text="Open or mitigating, non-deleted risks across the caller's projects.",
    )
    cross_project_link_count = serializers.IntegerField(
        read_only=True,
        help_text=(
            "Accepted dependencies whose predecessor and successor sit in two different "
            "projects of this program."
        ),
    )
    slipping_cross_project_link_count = serializers.IntegerField(
        read_only=True,
        allow_null=True,
        help_text=METRIC_DEFINITIONS["rollup.slipping_cross_project_link_count"],
    )


class ProgramRollupCriticalProjectSerializer(serializers.Serializer[dict[str, Any]]):
    """The rollup's ``critical_project`` (#4855): the worst-placed project the caller is on."""

    id = serializers.UUIDField(read_only=True)
    name = serializers.CharField(read_only=True)
    code = serializers.CharField(
        required=False,
        allow_blank=True,
        help_text="The project key, such as PLAT. Blank when the project has none.",
    )
    health = serializers.ChoiceField(
        choices=["on_track", "at_risk", "critical"],
        read_only=True,
        help_text="The project's schedule health band (the SPI proxy).",
    )


class ProgramRollupNextMilestoneSerializer(serializers.Serializer[dict[str, Any]]):
    """The rollup's ``next_milestone`` (#4855): the soonest milestone due today or later."""

    id = serializers.UUIDField(read_only=True)
    qualified_id = serializers.CharField(
        read_only=True, help_text="The milestone's citable reference (``PLAT-T-10``)."
    )
    name = serializers.CharField(read_only=True)
    date = serializers.DateField(
        read_only=True, help_text="The milestone's forecast finish (early_finish)."
    )
    project_id = serializers.UUIDField(read_only=True)
    project_name = serializers.CharField(read_only=True)


class ProgramHealthFieldsSerializer(serializers.Serializer[dict[str, Any]]):
    """The fields one :func:`health_band.program_health_facts` result publishes (ADR-1464).

    A base, never a response by itself: the program rollup and the program health list both
    extend it, so the two declare the same band by construction.
    """

    health_band = serializers.ChoiceField(
        choices=HEALTH_BAND_CHOICES,
        read_only=True,
        help_text=METRIC_DEFINITIONS["rollup.health_band"]
        + " An open enum: treat a value you do not know as not_computable.",
    )
    band_basis = serializers.ChoiceField(choices=BAND_BASIS_CHOICES, read_only=True)
    health_reason = serializers.ChoiceField(
        choices=PROGRAM_HEALTH_REASON_CHOICES,
        read_only=True,
        allow_null=True,
        help_text="Why health_band is not_computable; null when it was computed.",
    )
    health_as_of = serializers.DateTimeField(
        read_only=True,
        allow_null=True,
        help_text="The oldest forecast the band read; null when no project has one.",
    )
    derivation = inline_serializer(
        name="ProgramHealthDerivation",
        help_text="How health_band was reduced from the program's projects (ADR-1464).",
        fields={
            "rule": serializers.ChoiceField(choices=["worst"]),
            "driver_project": inline_serializer(
                name="ProgramHealthDriverProject",
                allow_null=True,
                help_text=(
                    "The project that set the band, with its own derivation. Null when the "
                    "caller cannot open it (see driver_restricted) or nothing is computable."
                ),
                fields={
                    "id": serializers.UUIDField(),
                    "name": serializers.CharField(),
                    "health_band_source": serializers.ChoiceField(
                        choices=HEALTH_BAND_SOURCE_CHOICES
                    ),
                    "derivation": health_derivation_schema("ProgramHealthDriverDerivation"),
                },
            ),
            "driver_restricted": serializers.BooleanField(
                help_text="True when the band came from a project the caller cannot open."
            ),
            "total": serializers.IntegerField(help_text="Projects contributing to the program."),
            "computable": serializers.IntegerField(
                help_text="How many have a band; the rest are left out of the reduction."
            ),
            "reported": serializers.IntegerField(
                help_text="How many of those bands are a project manager's report."
            ),
        },
    )


class ProgramHealthSummarySerializer(ProgramHealthFieldsSerializer):
    """One row of ``GET /api/v1/programs/health-summary/``: a program and its own band."""

    id = serializers.UUIDField(read_only=True)
    name = serializers.CharField(read_only=True)


class ProgramRollupSerializer(ProgramHealthFieldsSerializer):
    """Response for ``GET /api/v1/programs/{id}/rollup/`` (ADR-0088, #3652).

    Matches :func:`trueppm_api.apps.projects.program_rollup.compute_program_rollup`
    exactly — see that function's docstring for the aggregation semantics.
    """

    aggregation_policy = serializers.CharField(read_only=True)
    policy_available = serializers.BooleanField(read_only=True)
    policy_unavailable_reason = serializers.CharField(
        read_only=True,
        allow_null=True,
        help_text=(
            "Why the chosen policy fell back to average, or null when it was honored. "
            "cost_restricted: weighted_by_budget is applied only for a caller who may "
            "see every contributing project's budget (program Admin+ and project "
            "Admin+ on each). no_budget: that caller's program has a project with no "
            "budget."
        ),
    )
    project_count = serializers.IntegerField(read_only=True)
    program_health = serializers.ChoiceField(
        choices=["on_track", "at_risk", "critical", "unknown"],
        read_only=True,
        help_text=METRIC_DEFINITIONS["program_health"],
    )
    program_health_reason = serializers.CharField(
        read_only=True,
        allow_null=True,
        help_text=(
            "Why program_health is unknown (rule 119): no_projects, or no_planned_work "
            "when no contributing project has work planned by today; else null."
        ),
    )
    kpis = serializers.DictField(child=ProgramRollupKpiEntrySerializer(), read_only=True)
    as_of = serializers.DateTimeField(
        read_only=True,
        help_text=(
            "When the server computed this payload (ADR-1314). Every figure here is "
            "read live at that moment, except p80_completion, which carries its own."
        ),
    )
    definitions = ProgramRollupDefinitionsSerializer(read_only=True)
    projects = ProgramRollupProjectRowSerializer(
        many=True,
        read_only=True,
        help_text=(
            METRIC_DEFINITIONS["rollup.project_row"]
            + " Sorted by slip (the largest P80 delta first, then projects with no delta) "
            "for a caller who may read Baselines; sorted by name for an agent that may not."
        ),
    )
    forecast = ProgramRollupKpiEntrySerializer(
        read_only=True,
        help_text=(
            "The p80_completion figure, served whether or not that KPI is enabled, so the "
            "overview's lead figure and its partial-rollup line always have a source."
        ),
    )
    summary = ProgramRollupSummarySerializer(
        read_only=True,
        help_text=(
            "The overview's supporting tiles: counts over the projects of this program the "
            "caller is a member of, served whether or not the matching KPI is enabled "
            "(#4799)."
        ),
    )
    critical_project = ProgramRollupCriticalProjectSerializer(
        read_only=True,
        allow_null=True,
        required=False,
        help_text=(
            METRIC_DEFINITIONS["rollup.critical_project"]
            + " Served whether or not any KPI is enabled. Absent for an agent that may "
            "not read Baselines, since the band it is chosen by is baseline-derived."
        ),
    )
    next_milestone = ProgramRollupNextMilestoneSerializer(
        read_only=True,
        allow_null=True,
        help_text=(
            METRIC_DEFINITIONS["rollup.next_milestone"]
            + " Served whether or not any KPI is enabled."
        ),
    )


class ProgramScheduleLaneSerializer(serializers.Serializer[dict[str, Any]]):
    """One project lane in :func:`render_program_schedule`'s ``projects`` list (#3652)."""

    id = serializers.UUIDField(read_only=True)
    name = serializers.CharField(read_only=True)
    accessible = serializers.BooleanField(read_only=True)
    can_subscribe_live = serializers.BooleanField(
        read_only=True,
        help_text=(
            "Whether this member project's live-update WebSocket will accept the "
            "requesting user — the same rule the socket enforces. When false the socket "
            "refuses with close code 4003, so clients should not subscribe to it."
        ),
    )
    duration = serializers.IntegerField(
        read_only=True, help_text="Lane's rolled-up working-day duration (#3597)."
    )


class ProgramScheduleTaskSerializer(serializers.Serializer[dict[str, Any]]):
    """One task row in :func:`render_program_schedule`'s ``tasks`` list (ADR-0120 D5, #3652).

    Discriminated by ``is_external``. When ``False`` the requester can read the
    owning project and every field below is populated (mirrors the project
    schedule's own task row, plus ``is_external``). When ``True`` the task is
    redacted to the ExternalTaskCard shape (title + CPM dates only,
    ``ExternalTaskCardSerializer``) and the full-only fields
    (``wbs_path``/``late_start``/``late_finish``/``total_float_days``/``duration``)
    are absent; ``project_name`` is present only on this branch. ``name``
    (full) and ``title`` (redacted) are mutually exclusive by construction —
    never both populated on the same row.
    """

    id = serializers.CharField(read_only=True)
    name = serializers.CharField(read_only=True, required=False)
    title = serializers.CharField(read_only=True, required=False)
    hex_id = serializers.CharField(read_only=True, allow_null=True)
    project_id = serializers.UUIDField(read_only=True)
    project_name = serializers.CharField(read_only=True, required=False)
    is_milestone = serializers.BooleanField(read_only=True)
    is_external = serializers.BooleanField(read_only=True)
    wbs_path = serializers.CharField(read_only=True, required=False, allow_null=True)
    early_start = serializers.DateField(read_only=True, allow_null=True)
    early_finish = serializers.DateField(read_only=True, allow_null=True)
    late_start = serializers.DateField(read_only=True, required=False, allow_null=True)
    late_finish = serializers.DateField(read_only=True, required=False, allow_null=True)
    total_float_days = serializers.IntegerField(read_only=True, required=False)
    is_critical = serializers.BooleanField(read_only=True, allow_null=True)
    duration = serializers.IntegerField(read_only=True, required=False, allow_null=True)
    milestone_at_day_end = serializers.BooleanField(
        read_only=True,
        required=False,
        help_text=(
            "#4079: True when a milestone sits at the END of its early_start day "
            "(it follows work). Present on full and redacted rows alike — it only "
            "says which edge of an already-disclosed day the milestone is on."
        ),
    )


class ProgramScheduleLinkSerializer(serializers.Serializer[dict[str, Any]]):
    """One leaf-level dependency edge in :func:`render_program_schedule`'s ``links`` list."""

    predecessor_id = serializers.CharField(read_only=True)
    successor_id = serializers.CharField(read_only=True)
    dep_type = serializers.CharField(read_only=True)
    lag_days = serializers.IntegerField(read_only=True)
    is_cross_project = serializers.BooleanField(read_only=True)


class ProgramScheduleSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/programs/{id}/schedule/`` (ADR-0120 D3/D5, #3652).

    Matches :func:`trueppm_api.apps.projects.program_schedule.render_program_schedule`
    exactly — see that function's docstring for the merge/redaction semantics.
    ``start_date``/``finish_date`` and every task-level date are ``null`` on the
    empty-graph path (no member project has a computed schedule yet).
    """

    program_id = serializers.UUIDField(read_only=True)
    start_date = serializers.DateField(read_only=True, allow_null=True)
    finish_date = serializers.DateField(read_only=True, allow_null=True)
    projects = ProgramScheduleLaneSerializer(many=True, read_only=True)
    tasks = ProgramScheduleTaskSerializer(many=True, read_only=True)
    links = ProgramScheduleLinkSerializer(many=True, read_only=True)
    critical_path = serializers.ListField(child=serializers.CharField(), read_only=True)
    cross_project_edge_count = serializers.IntegerField(read_only=True)


class ProgramResourceContentionTaskSerializer(serializers.Serializer[dict[str, Any]]):
    """One task span in ``ProgramViewSet.resource_contention``'s ``resources[].tasks`` (#3652)."""

    assignment_id = serializers.UUIDField(read_only=True)
    id = serializers.UUIDField(read_only=True)
    name = serializers.CharField(read_only=True)
    qualified_id = serializers.CharField(
        required=False, help_text="Project-qualified task reference, such as PLAT-T-10."
    )
    project_id = serializers.UUIDField(read_only=True)
    project_name = serializers.CharField(read_only=True)
    early_start = serializers.DateField(read_only=True, allow_null=True)
    early_finish = serializers.DateField(read_only=True, allow_null=True)
    scheduled_start = serializers.DateField(
        read_only=True,
        allow_null=True,
        help_text="Task's SPAN start (ADR-0752); null until the next CPM recalculation.",
    )
    units = DecimalStringField(read_only=True)
    status = serializers.CharField(read_only=True)


class ProgramResourceContentionResourceSerializer(serializers.Serializer[dict[str, Any]]):
    """One resource row in :meth:`ProgramViewSet.resource_contention`'s ``resources`` list (#3652).

    ``email`` is deliberately absent (#3599) — see the view for why echoing it
    here would reopen the #891 harvest control. ``max_units`` is the
    person's own capacity, never a per-project override (#3574; see the view docstring).
    """

    id = serializers.UUIDField(read_only=True)
    name = serializers.CharField(read_only=True)
    resource_kind = serializers.ChoiceField(choices=ResourceKind.choices, read_only=True)
    max_units = DecimalStringField(read_only=True)
    max_units_source = max_units_source_field(
        "Never `project_override` here: this read spans several projects, so no single "
        "project's override applies."
    )
    capacity_periods = capacity_periods_field()
    tasks = ProgramResourceContentionTaskSerializer(many=True, read_only=True)


class ProgramResourceContentionSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/programs/{id}/resource-contention/`` (ADR-0031, #3652)."""

    program_id = serializers.UUIDField(read_only=True)
    window_start = serializers.DateField(read_only=True)
    window_end = serializers.DateField(read_only=True)
    resources = ProgramResourceContentionResourceSerializer(many=True, read_only=True)
    resource_count = serializers.IntegerField(read_only=True)
    truncated = serializers.BooleanField(read_only=True)


class ProgramRiskPolicySerializer(_RelockOnUpdateMixin, serializers.ModelSerializer[Program]):
    """GET/PATCH payload for ``/api/v1/programs/{id}/risk-policy/`` (#529).

    Wraps the two ``risk_*`` columns on Program. Both fields are partial-
    updatable. Enum and range are enforced server-side so the UI can stay
    thin — DRF's ``ChoiceField`` rejects unknown values; the explicit
    ``min_value``/``max_value`` mirror the model-level validators so a
    well-formed PATCH never reaches the database with an out-of-range int.
    """

    slip_propagation = serializers.ChoiceField(
        source="risk_slip_propagation",
        choices=[],  # populated in __init__ to avoid import-cycle at class build
        help_text=(
            "What the program does when a cross-project link's predecessor is slipping. "
            "none: nothing is measured or shown. warn: links are allowed and the overview "
            "counts the ones waiting on a slipping task. block: as warn, and creating or "
            "accepting a link onto a slipping predecessor is refused with 422 "
            "cross_project_slip_blocked. Existing links are never removed."
        ),
    )
    escalation_days = serializers.IntegerField(
        source="risk_escalation_days",
        min_value=1,
        max_value=30,
        help_text=(
            "How many calendar days behind its active baseline a predecessor's forecast "
            "finish must be to count as slipping."
        ),
    )

    class Meta:
        model = Program
        fields = ["slip_propagation", "escalation_days"]

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        from trueppm_api.apps.projects.models import SlipPropagation

        self.fields["slip_propagation"].choices = SlipPropagation.choices  # type: ignore[attr-defined]


class CeremonyTemplateSerializer(serializers.ModelSerializer[CeremonyTemplate]):
    """Read/write serializer for program ceremony templates (ADR-0079).

    Enforces four rules the API contract requires:

    1. ``name`` is rejected if it matches the Scrum reserved-vocabulary list
       (Sprint Planning, Sprint Review, etc.) — those events belong to the
       per-sprint surface, not program-level cadence. This is a server-side
       guard against silent boundary drift even if the UI is bypassed.
    2. ``cadence_day`` and ``cadence_time`` are required for time-of-day
       cadences (weekly/biweekly/monthly) and forbidden for ``on_milestone``
       (cleared to ``""``/``None`` if supplied).
    3. ``duration_minutes`` is bounded to a sane meeting range (5–1440 min)
       so the UI does not have to defend against pathological values.
    4. ``name`` is unique among the program's non-deleted ceremonies.
    """

    class Meta:
        model = CeremonyTemplate
        fields = [
            "id",
            "server_version",
            "program",
            "name",
            "cadence_type",
            "cadence_day",
            "cadence_time",
            "duration_minutes",
            "owner_role",
            "enabled",
            "created_by",
            "created_at",
            "updated_at",
        ]
        read_only_fields = [
            "id",
            "server_version",
            "program",
            "created_by",
            "created_at",
            "updated_at",
        ]

    def validate_name(self, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise serializers.ValidationError("Name is required.")
        if normalized.casefold() in RESERVED_SCRUM_CEREMONY_NAMES:
            raise serializers.ValidationError(
                "Sprint events (Sprint Planning, Review, Retrospective, Daily Scrum) "
                "are configured per-sprint, not as program-level ceremonies. "
                'Try a program-level name like "Program sync" or "Steering committee".'
            )
        # ``program`` is read-only (bound from the URL), so DRF builds no validator
        # for the partial (program, name) unique constraint and a duplicate would
        # surface as an IntegrityError 500 (#5313). The match is exact, like the
        # constraint's, which stays the backstop for concurrent writers.
        program_id: object = None
        if self.instance is not None:
            program_id = self.instance.program_id
        elif view := self.context.get("view"):
            program_id = view.kwargs["program_pk"]
        if program_id is not None:
            clash = CeremonyTemplate.objects.filter(
                program_id=str(program_id), name=normalized, is_deleted=False
            )
            if self.instance is not None:
                clash = clash.exclude(pk=self.instance.pk)
            if clash.exists():
                raise serializers.ValidationError(
                    "A ceremony with this name already exists in this program."
                )
        return normalized

    def validate_duration_minutes(self, value: int) -> int:
        if value < 5 or value > 1440:
            raise serializers.ValidationError("Duration must be between 5 and 1440 minutes.")
        return value

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # Resolve effective cadence_type for partial updates.
        cadence_type = attrs.get("cadence_type")
        if cadence_type is None and self.instance is not None:
            cadence_type = self.instance.cadence_type

        if cadence_type == CeremonyCadenceType.ON_MILESTONE:
            # Strip incoming day/time so on-milestone rows can never carry
            # stale wall-clock metadata from a prior cadence_type.
            attrs["cadence_day"] = ""
            attrs["cadence_time"] = None
        else:
            # weekly / biweekly / monthly all need a wall-clock anchor.
            effective_day = attrs.get(
                "cadence_day",
                getattr(self.instance, "cadence_day", "") if self.instance else "",
            )
            effective_time = attrs.get(
                "cadence_time",
                getattr(self.instance, "cadence_time", None) if self.instance else None,
            )
            if not effective_day:
                raise serializers.ValidationError(
                    {"cadence_day": "Day is required for time-of-day cadences."}
                )
            if effective_time is None:
                raise serializers.ValidationError(
                    {"cadence_time": "Time is required for time-of-day cadences."}
                )

        return attrs


class PhaseGateConfigSerializer(serializers.ModelSerializer[PhaseGateConfig]):
    """Read/write serializer for the singleton phase-gate config (ADR-0079).

    No ``program`` write field: the row is bound to its program by URL and
    looked up via ``get_or_create`` in the view layer. ``invite_template`` is
    free text in v1 — variable substitution against ``{{milestone.name}}`` etc.
    is a downstream calendar-integration follow-up.
    """

    class Meta:
        model = PhaseGateConfig
        fields = [
            "id",
            "server_version",
            "program",
            "enabled",
            "invite_template",
            "updated_at",
        ]
        read_only_fields = [
            "id",
            "server_version",
            "program",
            "updated_at",
        ]


class BacklogItemSerializer(serializers.ModelSerializer[BacklogItem]):
    """Read/write serializer for program backlog items (ADR-0069, #737).

    ``program`` is bound by URL (set in the view's ``perform_create``) and is
    read-only here so a client cannot retarget an item to another program by
    payload. ``pulled_*`` are read-only — they are written only by the ``pull``
    action via ``backlog_services``. ``status`` is writable for archive /
    un-archive (PROPOSED ↔ ARCHIVED) but ``validate_status`` rejects a direct
    set to ``PULLED``: the only PROPOSED→PULLED path is the ``pull`` action.
    ``tags`` is a free-form list of short strings.

    ``pulled_task_project_*`` expose where a PULLED item landed (#1994): the list
    serializer returned only the task *id*, so the web client knew the project
    only optimistically (from the pull the user just performed) and lost it after
    a reload — the "Pulled" row could no longer say where the item went, and no
    deep-link to the created task was reconstructable. These read-only fields
    carry the target project id + name so wayfinding survives a refetch. Both are
    ``None`` for a not-yet-pulled item (DRF short-circuits the source traversal
    when ``pulled_task`` is ``None``); ``get_queryset`` select_relates
    ``pulled_task__project`` so they cost no extra query.

    ``pulled_task`` and the ``pulled_task_*`` fields are all ``None`` when the
    caller cannot read the project the item landed in (``status`` and
    ``pulled_at`` still say it was pulled). Fails closed without a request.
    """

    # allow_null so a not-yet-pulled item (pulled_task is None) serializes these
    # as ``null`` rather than DRF dropping the keys via SkipField — the web client
    # expects both keys present on every row (null until pulled).
    pulled_task_project_id = serializers.UUIDField(
        source="pulled_task.project_id",
        read_only=True,
        allow_null=True,
        help_text=(
            "The project the item was pulled into; null before a pull, "
            "or when you have no access to that project."
        ),
    )
    pulled_task_project_name = serializers.CharField(
        source="pulled_task.project.name",
        read_only=True,
        allow_null=True,
        help_text=(
            "Name of the project the item was pulled into; null before a pull, "
            "or when you have no access to that project."
        ),
    )
    pulled_task_qualified_id = serializers.SerializerMethodField(
        help_text=(
            "The pulled task's citable reference (``PLAT-T-10``); null before a pull, "
            "or when you cannot read the project it landed in."
        )
    )

    @extend_schema_field(serializers.CharField(allow_null=True))
    def get_pulled_task_qualified_id(self, obj: BacklogItem) -> str | None:
        task = self._readable_pulled_task(obj)
        return None if task is None else format_qualified_task_ref(task)

    def _readable_pulled_task(self, obj: BacklogItem) -> Task | None:
        """The pulled task, or None when the caller cannot read its project."""
        task = obj.pulled_task
        if task is None:
            return None
        landed = {
            row.pulled_task.project_id
            for row in _page_rows(self, obj)
            if row.pulled_task is not None
        }
        if task.project_id not in _page_readable_project_ids(self, landed):
            return None
        return task

    def to_representation(self, instance: BacklogItem) -> dict[str, Any]:
        data = super().to_representation(instance)
        if self._readable_pulled_task(instance) is None:
            for field in ("pulled_task", "pulled_task_project_id", "pulled_task_project_name"):
                data[field] = None
        return data

    class Meta:
        model = BacklogItem
        fields = [
            "id",
            "server_version",
            "program",
            "title",
            "description",
            "item_type",
            "status",
            "tags",
            "priority_rank",
            "story_points",
            "pulled_task",
            "pulled_task_project_id",
            "pulled_task_project_name",
            "pulled_task_qualified_id",
            "pulled_at",
            "pulled_by",
            "created_by",
            "created_at",
            "updated_at",
        ]
        read_only_fields = [
            "id",
            "server_version",
            "program",
            "pulled_task",
            "pulled_task_project_id",
            "pulled_task_project_name",
            "pulled_at",
            "pulled_by",
            "created_by",
            "created_at",
            "updated_at",
        ]
        extra_kwargs = {
            "pulled_task": {
                "help_text": (
                    "The task the item was pulled into; null before a pull, or when "
                    "you have no access to that task's project."
                )
            }
        }

    def validate_title(self, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise serializers.ValidationError("Title is required.")
        return normalized

    def validate_status(self, value: str) -> str:
        # PULLED is reachable only through the pull action — it records the
        # created Task and bumps both rows atomically. Allowing a bare PATCH to
        # PULLED would leave pulled_task NULL and desync the lifecycle.
        if value == BacklogItemStatus.PULLED:
            raise serializers.ValidationError(
                "An item becomes 'pulled' only via the pull action, not a direct update."
            )
        return value

    def validate_tags(self, value: Any) -> list[str]:
        if not isinstance(value, list):
            raise serializers.ValidationError("tags must be a list of strings.")
        cleaned: list[str] = []
        for tag in value:
            if not isinstance(tag, str):
                raise serializers.ValidationError("Each tag must be a string.")
            tag = tag.strip()
            if tag and tag not in cleaned:
                cleaned.append(tag)
        return cleaned


BACKLOG_BATCH_PULL_MAX = 100


class BacklogItemBatchPullSerializer(serializers.Serializer[dict[str, Any]]):
    """Body of ``POST /programs/{id}/backlog-items/pull-batch/`` (#1993).

    The list is bounded because the whole batch runs in one request transaction,
    holding a row lock on every item until it commits.
    """

    project_id = serializers.UUIDField()
    item_ids = serializers.ListField(
        child=serializers.UUIDField(), min_length=1, max_length=BACKLOG_BATCH_PULL_MAX
    )

    def validate_item_ids(self, value: list[Any]) -> list[Any]:
        if len(set(value)) != len(value):
            raise serializers.ValidationError("item_ids must not repeat an item.")
        return value


class _OwnerFirstAssignmentList(serializers.ListSerializer[Any]):
    """Nested assignments with the task's assignee first (#5366).

    Clients name the first entry as the task's owner, so it must agree with
    ``Task.assignee``; the rest keep ``TASK_ASSIGNMENT_ORDER``. That order is
    applied by the database (the same collation the over-allocation subquery
    uses), so only the assignee is moved here, with a stable sort over the
    ``ordered_assignments_prefetch()`` rows.
    """

    def to_representation(self, data: Any) -> Any:
        task = getattr(data, "instance", None)
        rows = data
        if isinstance(data, models.Manager):
            if "assignments" in getattr(task, "_prefetched_objects_cache", {}):
                rows = data.all()
            else:
                rows = data.select_related("resource").order_by(*TASK_ASSIGNMENT_ORDER)
        assignee_id = getattr(task, "assignee_id", None)
        if assignee_id is not None:
            rows = sorted(rows, key=lambda row: row.resource.user_id != assignee_id)
        return super().to_representation(rows)


def _owner_user_id(task: Task) -> Any:
    """The user the task's over-allocation flag describes (#5354, #5366).

    The same person ``annotate_tasks_queryset``'s ``_overalloc_subject`` picks: the
    assignee when they hold an assignment or nobody does, else the person linked to
    the first assignment. Reads the ``ordered_assignments_prefetch()`` rows, so it
    costs a list read no query.
    """
    if "assignments" in getattr(task, "_prefetched_objects_cache", {}):
        rows = list(task.assignments.all())
    else:
        rows = list(task.assignments.select_related("resource").order_by(*TASK_ASSIGNMENT_ORDER))
    assignee_id = task.assignee_id
    # An unassigned task must not match a resource linked to nobody (NULL never equals
    # NULL in the annotation either).
    holds_one = assignee_id is not None and any(r.resource.user_id == assignee_id for r in rows)
    if not rows or holds_one:
        return assignee_id
    return rows[0].resource.user_id


class TaskAssignmentSerializer(serializers.ModelSerializer[TaskResource]):
    """Lightweight read-only serializer for task-resource assignments.

    Nested inside TaskSerializer so the Gantt can display assignee chips
    without a separate API call per task.
    """

    resource_id = serializers.UUIDField(source="resource.id", read_only=True)
    resource_name = serializers.CharField(source="resource.name", read_only=True)
    # So a client never draws an AI agent, machine or crew as a person.
    resource_kind = serializers.ChoiceField(
        source="resource.resource_kind", choices=ResourceKind.choices, read_only=True
    )

    class Meta:
        model = TaskResource
        list_serializer_class = _OwnerFirstAssignmentList
        fields = ["resource_id", "resource_name", "resource_kind", "units"]
        read_only_fields = fields


#: Maximum ``owners`` entries carried on one task write (#3596).
#:
#: ``owners`` is an upsert keyed by resource, so a payload's *useful* length is bounded
#: by the project's roster; entries beyond that are either duplicates or noise. Without a
#: cap the only bound was ``DATA_UPLOAD_MAX_MEMORY_SIZE`` (100 MB), and because
#: ``apply_task_owners`` deliberately replays the payload **entry by entry** into the
#: ADR-0394 audit trail and the ``assignment_*`` fanout, one write naming one rostered
#: resource ~100k times **with the units changing between entries** minted ~100k
#: ``TaskActivityEvent`` rows and ~100k ``broadcast_board_event`` calls to every connected
#: project member. The units have to vary: ``_write_one_owner`` returns no event and
#: writes no audit row for a re-write at the same units, so a constant repeat costs one
#: of each. That makes the amplification a payload the caller shapes, not an accident.
#:
#: 100 is chosen, not arbitrary: it is twice the closest shipped per-task budget
#: (``MAX_ATTACHMENTS_PER_TASK = 50``) and a fifth of the per-batch
#: ``TASK_BULK_MAX_OPERATIONS = 500``, keeping a single row's budget strictly under the
#: batch's for the same reason ``operations`` and ``dependencies`` hold separate budgets.
#: A task with more than 100 named owners is not a plan, and the cap cuts the blast
#: radius of one write by three orders of magnitude.
MAX_TASK_OWNERS_PER_WRITE = 100

#: Emitted verbatim on a payload over the cap. States the limit and the two ways out —
#: a bare "no more than N elements" leaves a caller who hit it with nowhere to go.
MSG_TOO_MANY_OWNERS = (
    "A task write may name at most {max_length} owners. Remove duplicate resource ids "
    "(naming the same resource twice only records an extra units change), or split the "
    "assignment across several task writes — owners are upserted, so a later write "
    "never removes an owner named by an earlier one."
)


class TaskOwnerWriteSerializer(serializers.Serializer[dict[str, Any]]):
    """One inbound owner assignment carried on a task write (ADR-0774, #2718).

    The write-side counterpart to ``TaskAssignmentSerializer``. Deliberately takes a
    resource **id**, never free text: the Project Designer's ``@ana`` token resolves the
    name client-side against the roster it already holds, so no name-collision surface
    reaches the server (ADR-0774 §3, contrast #2485).

    ``units`` is a fraction of full capacity — ``1.0`` is 100%, matching
    ``TaskResource.units`` and ``TaskResourceSerializer``. The token's ``@ana:50``
    percent form is a web-only presentation and is divided by 100 before it gets here;
    one conversion, in one place.
    """

    resource = serializers.UUIDField()
    units = serializers.DecimalField(
        max_digits=4,
        decimal_places=2,
        required=False,
        default=Decimal("1.0"),
        min_value=MIN_ASSIGNMENT_UNITS,
        max_value=MAX_ASSIGNMENT_UNITS,
    )


class AcceptanceCriterionSerializer(serializers.ModelSerializer[AcceptanceCriterion]):
    """Read/write serializer for a story's acceptance criteria (ADR-0105 §2).

    The review trail (``met_by``/``met_at``) is read-only and exposed as the criterion's
    status with attribution; it is never aggregated to a PMO surface and never rendered as
    a per-person column (the VoC privacy guard). ``met`` is set by ticking the criterion;
    the service layer stamps ``met_by``/``met_at`` when that happens.
    """

    met_by_name = serializers.SerializerMethodField()

    class Meta:
        model = AcceptanceCriterion
        fields = [
            "id",
            "task",
            "text",
            "given",
            "when",
            "then",
            "met",
            "position",
            "met_by_name",
            "met_at",
            "server_version",
        ]
        read_only_fields = ["id", "server_version", "met_at", "met_by_name"]

    def get_met_by_name(self, obj: AcceptanceCriterion) -> str | None:
        user = obj.met_by
        if user is None:
            return None
        return user.get_full_name() or user.get_username()

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # A criterion may not be reparented to another task. Without this, the writable
        # ``task`` FK is a cross-project write-IDOR: a member of project A could PATCH a
        # criterion's ``task`` to a project-B task (object perms only check the *existing*
        # task's project). Criteria never legitimately move tasks — split copies them.
        if (
            self.instance is not None
            and "task" in attrs
            and attrs["task"].pk != self.instance.task_id
        ):
            raise serializers.ValidationError(
                {"task": "A criterion cannot be moved to another task."}
            )
        return attrs


# Upper bound on a resize span (#951). ``planned_finish`` derives a working-day
# duration via a day-by-day count; an unbounded finish date is a CPU-burn DoS
# vector, so a span beyond this is rejected. ~100 years — far past any real task.
MAX_TASK_SPAN_DAYS = 36525


class TaskLabelChipSerializer(serializers.ModelSerializer[Label]):
    """Lightweight read-only label serializer nested inside ``TaskSerializer``.

    Carries only the fields the board card / schedule drawer pill needs (color is
    the stable enum key — the frontend maps it to theme-aware AA-safe tokens).
    Nested so the board renders label pills without a per-task round-trip; the
    viewset prefetches ``labels`` to keep it O(1).
    """

    class Meta:
        model = Label
        fields = ["id", "name", "color", "position"]
        read_only_fields = fields


class LabelSerializer(serializers.ModelSerializer[Label]):
    """Read/write serializer for the project-scoped label catalog (ADR-0400).

    ``color`` is validated against the fixed ``LabelColor`` enum by the choices
    field. ``name`` is normalized (trimmed) and checked for case-insensitive
    uniqueness within the project so a clean 400 is returned instead of a raw
    IntegrityError on the ``uniq_label_name_per_project`` constraint. ``project``
    and ``created_by`` are stamped by the viewset, never client-supplied.

    ``task_count`` is the number of non-deleted tasks carrying the label, fed by
    the ``task_count`` annotation on ``LabelViewSet.get_queryset`` (a single
    ``Count`` — no N+1). ``default=0`` keeps it safe on bare-instance write paths
    (create/update serialize the un-annotated saved instance), so the field is
    meaningful on list/retrieve where the annotation is present.

    ``position`` is bounded at 0 although the column is a signed ``SmallIntegerField``:
    the seed document declares ``minimum: 0`` for it, so a negative position made
    ``GET /projects/{id}/export/`` emit a document that violates its own response
    schema and that the importer refuses.
    """

    task_count = serializers.IntegerField(read_only=True, default=0)

    class Meta:
        model = Label
        fields = ["id", "name", "color", "position", "server_version", "created_at", "task_count"]
        read_only_fields = ["id", "server_version", "created_at", "task_count"]
        extra_kwargs = {"position": {"min_value": 0}}

    def validate_name(self, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise serializers.ValidationError("Label name cannot be blank.")
        return cleaned

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # Case-insensitive uniqueness within the project. ``project`` is injected
        # by the viewset via serializer.save(project=...), so read it from the
        # instance (update) or the viewset-provided context (create).
        name = attrs.get("name")
        if name is not None:
            project_id = (
                self.instance.project_id
                if self.instance is not None
                else self.context.get("project_id")
            )
            if project_id is not None:
                clash = Label.objects.filter(
                    project_id=project_id,
                    name__iexact=name,
                    is_deleted=False,
                )
                if self.instance is not None:
                    clash = clash.exclude(pk=self.instance.pk)
                if clash.exists():
                    raise serializers.ValidationError(
                        {"name": "A label with this name already exists in this project."}
                    )
        return attrs


class LabelCopySerializer(serializers.Serializer[Any]):
    """Body of ``POST /projects/{id}/labels/copy/`` (#3802)."""

    source_project_id = serializers.UUIDField()


class LabelCopyResultSerializer(serializers.Serializer[Any]):
    """What a label copy did: rows created, and the names it left out and why."""

    created = LabelSerializer(many=True, read_only=True)
    skipped_existing = serializers.ListField(child=serializers.CharField(), read_only=True)
    skipped_over_limit = serializers.ListField(child=serializers.CharField(), read_only=True)


# Values of the task list's ``assignee_overalloc_state`` annotation
# (``annotate_tasks_queryset``). One integer carries both serializer flags so the
# per-row overallocation subqueries run once rather than once per flag.
OVERALLOC_NONE = 0
OVERALLOC_TRACKED = 1
OVERALLOC_WITH_ESTIMATE = 2
# The annotation packs two of those verdicts: ``own + RADIX * capped``. ``own`` measures
# the owner's load against their undated capacity, ``capped`` against their availability
# baseline on the days it covers (#5113). Either one flags the row; which one did decides
# the capacity published beside the flag.
OVERALLOC_BASELINE_RADIX = 3


class _OverallocStateField(serializers.BooleanField):
    """A boolean read off ``assignee_overalloc_state``: true at or above ``threshold``.

    A row without the annotation (a serializer used outside the viewset) falls back
    to the field's ``default`` rather than inventing a warning.
    """

    def __init__(self, threshold: int, **kwargs: Any) -> None:
        self.threshold = threshold
        super().__init__(**kwargs)

    def to_representation(self, value: Any) -> bool:
        if isinstance(value, bool):
            return value
        return max(divmod(int(value), OVERALLOC_BASELINE_RADIX)) >= self.threshold


class PendingCommitmentSlipSerializer(serializers.Serializer[dict[str, Any]]):
    """The task read's ``pending_commitment_slip`` object (ADR-1485 D1)."""

    scope_change_id = serializers.UUIDField(read_only=True)
    sprint_id = serializers.UUIDField(read_only=True)
    proposed_start = serializers.DateField(read_only=True, allow_null=True)
    proposed_finish = serializers.DateField(read_only=True, allow_null=True)
    batch_id = serializers.UUIDField(read_only=True, allow_null=True)
    reason = serializers.CharField(read_only=True, help_text="The requester's reason, or empty.")


class _TaskAssigneeField(serializers.PrimaryKeyRelatedField[Any]):
    """The ``Task.assignee`` write FK, resolvable only among assignable users (#5003).

    The queryset is the authorization rule (#684, #4596), not a pre-filter for a
    later check. A pk that names no account and a pk that names an ineligible one
    both miss it and raise the same ``does_not_exist`` error at the same
    validation stage, so a write cannot be used to learn which account ids exist.
    A check in ``validate()`` could not give that: ``validate()`` is skipped when
    any field fails, so the two cases would diverge on a multi-error body.
    """

    default_error_messages = {
        "does_not_exist": "The assignee must be a member of this project.",
    }

    def get_queryset(self) -> Any:
        return cast("TaskSerializer", self.parent).assignable_users()


class _TaskOnBehalfOfField(_TaskAssigneeField):
    """The ``Task.on_behalf_of`` write FK, under ``_TaskAssigneeField``'s rule (#5003).

    Also accepts the instance's current value unchanged: a full-row echo (sync
    upload, PUT) must not be refused once that principal is deactivated or has left
    the project. The echoed id is one the task read already shows.
    """

    default_error_messages = {
        "does_not_exist": "on_behalf_of must be a member of this project.",
    }

    def to_internal_value(self, data: Any) -> Any:
        inst = getattr(self.parent, "instance", None)
        current = getattr(inst, "on_behalf_of_id", None)
        if inst is not None and current is not None and str(data) == str(current):
            return inst.on_behalf_of
        return super().to_internal_value(data)


class BlockingTaskDetailSerializer(serializers.Serializer[dict[str, Any]]):
    """Shape of ``TaskSerializer.blocking_task_detail`` (the soft "waiting on" pointer)."""

    id = serializers.UUIDField(read_only=True)
    short_id = serializers.CharField(read_only=True, help_text="``T-<n>``, or empty.")
    qualified_id = serializers.CharField(
        read_only=True, help_text="The task's citable reference (``PLAT-T-10``)."
    )
    title = serializers.CharField(read_only=True)


class BlockedByRefSerializer(serializers.Serializer[dict[str, Any]]):
    """Shape of ``TaskSerializer.blocked_by``: the actor who flagged the task blocked."""

    id = serializers.CharField(read_only=True, help_text="User primary key as a decimal string.")
    username = serializers.CharField(read_only=True)


class MilestoneRollupPayloadSerializer(serializers.Serializer[dict[str, Any]]):
    """Shape of ``TaskSerializer.milestone_rollup`` (ADR-0074); aggregated only."""

    percent_complete = serializers.FloatField(read_only=True, allow_null=True)
    rollup_basis = serializers.ChoiceField(choices=["points", "tasks", "none"], read_only=True)
    variance_days = serializers.IntegerField(read_only=True, allow_null=True)
    sprint_scope_changed = serializers.BooleanField(read_only=True)
    scope_change_sprint_id = serializers.CharField(read_only=True, allow_null=True)
    binding_drifted = serializers.BooleanField(read_only=True)
    sprint_count = serializers.IntegerField(read_only=True)


class MilestoneTargetingSprintSerializer(serializers.Serializer[dict[str, Any]]):
    """One sprint feeding a milestone (``services._targeting_sprint_rows``, #2644).

    Carries dates and names only: a team's points and velocity stay behind their own
    audience gate (ADR-0104).
    """

    id = serializers.UUIDField(read_only=True)
    name = serializers.CharField(read_only=True)
    state = serializers.ChoiceField(choices=SprintState.choices, read_only=True)
    variance_days = serializers.IntegerField(
        read_only=True,
        allow_null=True,
        help_text=(
            "Calendar days this sprint's planned finish lands after (+) or before (-) the "
            "milestone. Null for a completed sprint and when the milestone has no computed finish."
        ),
    )


#: ``custom_fields`` is a map keyed by field id, so its keys are data and cannot be
#: declared as properties; the value is typed by the field's ``field_type``.
CUSTOM_FIELD_VALUE_MAP_SCHEMA: dict[str, Any] = {
    "type": "object",
    "description": (
        "Per-task custom-field values keyed by field id. Value type follows the "
        "field's field_type (string/number/bool/ISO-date/option-key/array/"
        "{id,name,initials} person). Unset fields are omitted."
    ),
    "additionalProperties": {
        "oneOf": [
            {"type": "string"},
            {"type": "number"},
            {"type": "boolean"},
            {"type": "array", "items": {"type": "string"}},
            {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "name": {"type": "string"},
                    "initials": {"type": "string"},
                },
            },
        ]
    },
}


#: Published on every task read model that carries the field, so the three schemas agree.
DURATION_IS_PLACEHOLDER_HELP = (
    "True while `duration` is the default a bulk create stored because the row sent no "
    "duration. Cleared by the next write that sends `duration` or "
    "`planned_finish`, even with an unchanged value. False on a row with children and on "
    "a milestone, whose duration is not an estimate. False does not prove that a person "
    "chose the duration: rows created another way are never flagged."
)


#: Shared by the full task row and the Schedule bootstrap row, which serve one value.
RECURRENCE_TEMPLATE_ID_HELP = (
    "The recurring task that generated this row, or null for a row no recurrence "
    "generated. Occurrences of one series share it, so a client can group them. "
    "Null on the recurring task itself (see `has_recurrence`)."
)

#: Shared by the full task row and the Schedule bootstrap row, which serve one value.
EFFECTIVE_START_FLOOR_HELP = (
    "The date the scheduler will not start this task before, or null when nothing holds it: "
    "the task's own `planned_start`, else the start date of the sprint it is in. A milestone "
    "takes no sprint floor, and neither does a task in a canceled or deleted sprint. "
    "Read-only, derived from `planned_start` and the sprint."
)


#: Context key a view sets when it sends the assignee a reschedule notice itself after
#: saving, so an applied commitment slip does not announce the same start move twice.
RESCHEDULE_NOTICE_FOLLOWS = "reschedule_notice_follows"


class TaskSerializer(serializers.ModelSerializer[Task]):
    assignee = _TaskAssigneeField(
        queryset=get_user_model()._default_manager.all(), required=False, allow_null=True
    )

    # The three PERT estimate fields, shared by the phase-rollup lock and the
    # three-point ordering guard in ``validate()``. A frozenset so ``& set(attrs)``
    # gives a cheap "did the write touch any estimate?" test.
    _THREE_POINT_FIELDS: frozenset[str] = frozenset(
        {"optimistic_duration", "most_likely_duration", "pessimistic_duration"}
    )

    # Duration round-trips as integer working days.
    # CPM output fields are read-only — written by the scheduling engine.
    #
    # Baseline overlay fields: populated when the queryset is annotated with
    # an active or explicit baseline (TaskViewSet.get_queryset).  Null when no
    # baseline is active for the project.
    #
    # No ``default=None``: on a partial update (PATCH) DRF's ``get_default()``
    # raises ``SkipField`` when ``partial`` is set, which would DROP the key from
    # the response whenever the re-serialized instance lacks the (conditional)
    # baseline annotation — the response then omits a schema-required field and
    # fails conformance (#2127). ``allow_null=True`` alone emits ``null`` for the
    # missing-attribute case on every path, matching the documented pattern used
    # by ``pulled_task_project_*`` above.
    baseline_start = serializers.DateField(read_only=True, allow_null=True)
    baseline_finish = serializers.DateField(read_only=True, allow_null=True)

    # Human task reference (#2430). Server-owned for the same reason the risk
    # equivalents are (#929): the display form must not be re-derived by each
    # client. See the getters below.
    short_id_display = serializers.SerializerMethodField()
    qualified_id = serializers.SerializerMethodField()

    # Freshness signal (ADR-0143, #740): timestamp of the most recent non-deleted
    # TaskNote. Fed by the `latest_note_at` annotation in annotate_tasks_queryset;
    # `default=None` keeps it safe on bare-instance serialization paths.
    latest_note_at = serializers.DateTimeField(read_only=True, allow_null=True, default=None)

    # Write-only target finish date (#951). The Gantt resize handler sends the
    # date the user dropped the bar's right edge on instead of a calendar-day
    # duration; ``validate()`` converts it to a working-day ``duration`` via the
    # project's composed calendar so a bar dragged across a weekend or holiday commits the
    # correct working-day count, not the inflated calendar span. Never persisted —
    # ``duration`` remains the stored field; this is popped in ``validate()``.
    #
    # The ``help_text`` is the field's OpenAPI description (#3465): an integrator
    # building from the schema alone sees a writable date named like a constraint,
    # so the schema itself has to say it is not one. Set here, on the serializer,
    # because it is not a model field and carries no model ``help_text`` to inherit.
    planned_finish = serializers.DateField(
        required=False,
        allow_null=True,
        write_only=True,
        help_text=(
            "Write-only resize input, never stored or returned. The server converts it "
            "at write time into `duration`: the working days from the task's start to "
            "this date on the project calendar. It is NOT a finish-no-later-than "
            "constraint and is not currently enforced by the CPM backward pass, so a "
            "later change to a predecessor can move the task's finish past this date. "
            "To record a date the task should finish by, write `deadline`."
        ),
    )

    def get_short_id_display(self, obj: Task) -> str:
        """Compact, in-project task reference — ``T-8`` (#2430).

        ``short_id`` is stored as 8-character uppercase hex (``_next_short_id``
        formats ``object_sequence`` as ``{seq:08X}``), which leaked onto board cards
        as ``00000008`` / ``0000000A`` — a zero-padded hex string that reads as an
        internal identifier, not as "the eighth task". ``format_short_id_display``
        decodes the sequence back to the integer it always was and renders it
        unpadded, so task 10 reads ``T-10`` rather than ``0000000A``.

        Server-owned so web, mobile, and MCP all render the same reference. #929
        learned this the hard way on risks: three web formatters independently
        mis-parsed the hex scheme and collapsed every risk to ``R-0000``. The stored
        value is unchanged — this is a display projection, so there is no migration
        and existing ids keep their identity.
        """
        return format_short_id_display(obj.short_id, "T")

    def _project_code(self, obj: Task) -> str:
        """Owning project's code, without a query per row.

        TaskSerializer is read by paths that do not all ``select_related("project")``
        — the grooming board, for one, mirrors ``annotate_tasks_queryset``'s relation
        set by hand — so touching ``obj.project`` directly is an N+1 on those. Use the
        already-loaded relation when the caller did select it, and otherwise resolve
        each distinct project's code once into a memo on the serializer *context*.

        The memo belongs to the context rather than to ``self`` because the grooming
        board builds a fresh ``TaskSerializer`` per row and shares one context dict
        between them (``views.product_backlog``), so a per-instance memo would still
        be one query per story. A context is per-request by construction, which is
        also exactly as long as a project code can be trusted not to change.
        """
        if not obj.project_id:
            return ""
        loaded = obj._state.fields_cache.get("project")
        if loaded is not None:
            return loaded.code or ""
        # DRF types `context` as a read-only Mapping, but it is the very dict the
        # caller passed in — mutating it is how the memo outlives a single row.
        context = cast("dict[str, Any]", self.context)
        memo: dict[uuid.UUID, str] = context.setdefault("_task_project_codes", {})
        if obj.project_id not in memo:
            memo[obj.project_id] = (
                Project.objects.filter(pk=obj.project_id).values_list("code", flat=True).first()
                or ""
            )
        return memo[obj.project_id]

    def get_qualified_id(self, obj: Task) -> str:
        """Project-qualified task reference — ``PLAT-T-8`` (#2430, ADR-1237).

        Settings → General collects a ``Project code`` whose own help text promises
        it is "used as a prefix for task IDs and exports" — a promise nothing kept.
        This is the field that keeps it, and the one board cards render. Falls back
        to the compact ``T-8`` form when the project has no code (it is optional,
        #520), so the reference is never empty just because a code is unset. This
        is the same form ``GET /api/v1/resolve/`` accepts back as ``ref``.
        """
        display = self.get_short_id_display(obj)
        code = self._project_code(obj)
        return f"{code}-{display}" if code and display else display

    # Computed against the active baseline in working time (#4203). Positive = late.
    schedule_variance_days = serializers.SerializerMethodField()
    baseline_finish_variance_days = serializers.SerializerMethodField()

    # ADR-0752: scheduled_start (the model field) is exposed implicitly via
    # Meta.fields, same as early_start. scheduled_finish and remaining_duration
    # are serializer-computed — neither is a stored column (see the getters
    # below for why).
    scheduled_finish = serializers.SerializerMethodField()
    remaining_duration = serializers.SerializerMethodField()

    # Summary task annotations — computed from wbs_path hierarchy, not stored.
    # Why this edit was made, when the plan is committed (#2964). Write-only:
    # it is not stored on Task — it rides the edit into `HistoricalTask`'s
    # change reason and into the notice. Declared rather than read off
    # `request.data` so it gets validation, a schema entry and type safety; a raw
    # body read is the #2795 500 class (a body that is not a dict has no `.get`).
    #
    # Free text with no choices on purpose: a dropdown of blessed reasons collects
    # the nearest wrong one, which is worse than nothing because it looks like data.
    amend_reason = serializers.CharField(
        write_only=True,
        required=False,
        allow_blank=True,
        max_length=500,
        help_text=(
            "Why this change was made. Recorded in plan history and sent to the "
            "people assigned to the task when the project is committed. Ignored on "
            "a draft — authoring a plan nobody has agreed to yet carries no reason."
        ),
    )
    slip_reason = serializers.CharField(
        write_only=True,
        required=False,
        allow_blank=True,
        max_length=500,
        help_text=(
            "Why this date change moves committed work past the end of its active "
            "sprint (ADR-1485 D1). Required when a caller who can accept scope "
            "changes makes that change directly; recorded on the commitment-slip "
            "row. A caller without that authority gets a 409 instead."
        ),
    )
    is_summary = serializers.BooleanField(read_only=True, default=False)
    # is_phase — computed: a non-subtask task with >=1 structural (non-subtask)
    # child (ADR-0293). Status, percent, and logged time roll up from its children;
    # three-point estimate and assignee have no rollup (#5211). None can be set on a phase.
    # Distinct from is_summary: a leaf-with-subtasks is is_summary=True
    # but is_phase=False (its only children are drawer subtasks, not structure).
    is_phase = serializers.BooleanField(read_only=True, default=False)
    # Provenance of ``status`` (#3531): 'derived' on a phase (rolled up from its
    # leaves, not editable by anyone), 'none' on a declared container with no
    # children (no status exists yet — clients render a dash, not the stored
    # NOT_STARTED), 'committed' otherwise. Surfaces gate on this, never on is_phase.
    status_source = serializers.SerializerMethodField()
    status_rollup_count = serializers.IntegerField(read_only=True, default=0)
    parent_id = serializers.UUIDField(read_only=True, allow_null=True, default=None)

    # Sprint scope-change audit rows (ADR-0060).  Populated via prefetch_related
    # in TaskViewSet.get_queryset(); defaults to empty list when called outside
    # the viewset so the field is always safe to read.
    sprint_scope_changes = serializers.SerializerMethodField()
    # ADR-1485 D1: the date change on this task that is waiting for a decision, read
    # from the same prefetched rows, so it costs a list read no extra query.
    pending_commitment_slip = serializers.SerializerMethodField(
        help_text=(
            "A date change held for acceptance in the sprint the task is in now, or null. "
            "When more than one requester has one pending, the newest; "
            "`GET sprints/{id}/scope-changes/` lists all."
        )
    )

    # Nested resource assignments — read-only, used for Gantt assignee chips. The
    # order is a contract: the client's Owner is the first entry, and
    # assignee_is_overallocated is computed for that entry's person.
    assignments = TaskAssignmentSerializer(
        many=True,
        read_only=True,
        help_text=(
            "The task's resource assignments: the assignee's first, then by "
            "resource name, then by assignment id. The first entry is the task's "
            "owner, the person assignee_is_overallocated describes."
        ),
    )

    # Write-only companion to ``assignments`` (ADR-0774, #2718). The inline-authoring
    # path: the Project Designer's ``@ana`` token, the import Owner column, and the
    # seeded-landing owner action all express ownership through this and never through
    # ``assignee`` — a bare ``assignee`` contributes ZERO to every capacity, utilization,
    # heat-map and sprint-capacity number, silently and permanently.
    #
    # Upsert, not replace-set: owners not named are left alone, so a single ``@ana``
    # edit cannot delete a co-assignee somebody else added. Removal stays on
    # ``DELETE /task-resources/``.
    #
    # Authority is inherited, never restated — this rides whatever gates the surrounding
    # task write (``IsProjectMemberWrite`` on create, ``can_user_edit_task`` on update),
    # which is why it declares no permission class of its own: when the authoring-role
    # predicate lands (#2719) this picks up the corrected bar without being touched.
    #
    # Bounded at ``MAX_TASK_OWNERS_PER_WRITE`` (#3596). The cap lives on the list, not on
    # the distinct resources, because the cost this bounds is per *payload row*: the audit
    # replay and the ``assignment_*`` fanout are one each per entry by design, so
    # de-duplicating would silently change audit semantics ``apply_task_owners`` defends.
    # ``ListSerializer.to_internal_value`` checks it before ``validate`` runs, so an
    # oversized payload is refused without touching the roster query in ``_resolve_owners``.
    #
    # ``max_length`` is a ``ListSerializer`` argument (the stubs declare it there), and
    # ``many=True`` routes this construction through ``BaseSerializer.many_init`` — which
    # mypy cannot follow, so it checks the call against ``Serializer.__init__``.
    owners = TaskOwnerWriteSerializer(  # type: ignore[call-arg]
        many=True,
        write_only=True,
        required=False,
        max_length=MAX_TASK_OWNERS_PER_WRITE,
        error_messages={"max_length": MSG_TOO_MANY_OWNERS},
        # DRF checks ``max_length`` inline in ``ListSerializer.to_internal_value`` rather
        # than through a ``MaxLengthValidator``, and drf-spectacular derives ``maxItems``
        # only from validators — so the cap is invisible in the schema unless it is said
        # here. A client discovers a 400 it cannot see coming otherwise.
        #
        # This is why ``TaskBulkRequest.operations`` publishes a machine-readable
        # ``maxItems: 500`` and this does not: that one is a ``ListField``, which registers
        # a real validator. Attaching one here purely for the schema would be dead code —
        # ``to_internal_value`` raises first, so ``run_validators`` never sees the payload.
        help_text=(
            f"At most {MAX_TASK_OWNERS_PER_WRITE} entries. Owners are upserted, so a "
            "longer assignment can be split across several writes without any of them "
            "removing an owner named by an earlier one."
        ),
    )

    # Nested labels (ADR-0400) — read-only pills for board cards + schedule drawer.
    # Writes go through the task-nested attach/detach endpoints, never here, so the
    # replace-set lost-update race never exists. Prefetched in TaskViewSet.get_queryset.
    labels = TaskLabelChipSerializer(many=True, read_only=True)

    # Per-task custom-field values (#2143, ADR-0528) — flat {field_id: typed value} map,
    # read-only. Values ride Task.server_version (like labels); writes go through the
    # nested /tasks/<id>/field-values/<field_id>/ endpoint. Unset fields are omitted.
    # Prefetched (with the field def + user) in annotate_tasks_queryset — no N+1.
    custom_fields = serializers.SerializerMethodField()

    # "A machine wrote this row and nobody has touched it since" (ADR-0786 §5a),
    # published as a positive boolean rather than left for the client to derive
    # from ``seeded_at``/``edited_at``.
    #
    # It exists because the fact is otherwise carried by a NULL, and the one
    # consumer that matters most strips nulls: the MCP server compacts every
    # payload through ``_compact_mapping`` (packages/mcp/.../tools.py), which drops
    # keys whose value is None or "". An agent reading a seeded, untouched task
    # would therefore receive no ``edited_at`` key at all and could not tell "never
    # edited" — the entire signal — from "this MCP version does not publish the
    # field". Encoding a load-bearing fact in the absence of a key is unreadable to
    # a consumer that removes absent keys.
    #
    # Reads two already-loaded columns; no query, no annotation needed.
    is_untouched_seed = serializers.SerializerMethodField()
    # What "Delete untouched rows (N)" would remove for this row right now (#5171):
    # untouched, inside the sweep's window, and not held back because it sits above a
    # surviving row. Distinct from ``is_untouched_seed``, which keeps its meaning for
    # the margin tick and NextStrip. Computed once per request and project (see the
    # getter), so a task list is two queries, not two per row.
    is_deletable_untouched_seed = serializers.SerializerMethodField()

    # Computed readiness state for board cards (issue #179).  Derived from
    # assignee_id, baseline_start annotation, and has_predecessors annotation
    # added by TaskViewSet.get_queryset().
    readiness = serializers.SerializerMethodField()

    # Board batch 3 PPM signal annotations (ADR-0035).  Populated by
    # TaskViewSet.get_queryset(); default to safe zero values for callers that
    # bypass the viewset (e.g. nested serialization in tests).
    predecessor_count = serializers.IntegerField(read_only=True, default=0)
    is_blocked = serializers.BooleanField(read_only=True, default=False)
    linked_risks_count = serializers.IntegerField(read_only=True, default=0)
    linked_risks_max_severity = serializers.IntegerField(
        read_only=True, allow_null=True, default=None
    )

    # Progressive-disclosure signals (#2317, ADR-0605). The task drawer collapses an
    # empty optional Details section behind "Add detail"; these two report emptiness
    # for the sections whose content is fetched lazily by their own hook, so the
    # drawer never has to fire those queries just to learn the section is empty.
    # Populated by annotate_tasks_queryset(); a caller that bypasses the viewset
    # (nested serialization, tests) gets False — the section then renders as
    # revealable rather than wrongly expanded-and-empty.
    has_related_links = serializers.BooleanField(read_only=True, default=False)
    has_recurrence = serializers.BooleanField(read_only=True, default=False)
    # Set by annotate_tasks_queryset(); a caller that bypasses the viewset gets null.
    recurrence_template_id = serializers.UUIDField(
        read_only=True, allow_null=True, default=None, help_text=RECURRENCE_TEMPLATE_ID_HELP
    )

    # External-link summary (#767, ADR-0155): {count, worst_status} for the
    # at-a-glance link glyph on the task-list row / Gantt bar. Assembled from the
    # `external_link_count` / `external_link_worst_rank` annotations applied by
    # annotate_tasks_queryset(). worst_status is null when count is 0 (or when the
    # instance was serialized off the annotated queryset, e.g. a nested/test path).
    external_link_summary = serializers.SerializerMethodField()

    # Per-task Schedule Performance Index (#990 / API-first #986). Server-owned so
    # a headless/MCP client reads the schedule-health verdict instead of the web
    # re-deriving earned% / planned% from baseline dates. ``spi`` is the ratio
    # (>1 = ahead); ``spi_band`` is the threshold classification. Both null when
    # no active baseline is annotated or the task has not started per baseline.
    spi = serializers.SerializerMethodField()
    spi_band = serializers.SerializerMethodField()

    # Stalled verdict (#992 / API-first #986). ``dwell_days`` is the raw fact — how
    # long the task has sat in its current status column — and ``is_stalled`` is the
    # server-owned verdict the board card renders. Exposing both mirrors the
    # ``spi`` (fact) / ``spi_band`` (verdict) precedent so an MCP/headless client can
    # apply its own threshold instead of the web re-deriving the policy from
    # ``status_changed_at`` (ADR-0115 § Implementation Notes).
    dwell_days = serializers.SerializerMethodField()
    is_stalled = serializers.SerializerMethodField()

    # TODO(#73): cpi, actual_cost, and budget_at_completion remain intentionally
    # absent until the cost model (#73, #74) ships — earned-value cost indices
    # are not computable without an actual-cost source, so #990 adds SPI only and
    # does not invent a phantom server field here. The dead BoardCard CPI/cost
    # chips that read these never-populated fields are removed in the #992 web
    # closer. See ADR-0035 § Q5.

    # Wave 3 (#210) — passive overalloc indicator in the task detail drawer, beside
    # the Owner it shows (the first assignment, #5354). Annotated by
    # TaskViewSet.get_queryset(); defaults to False so the drawer never
    # shows a stale warning when called outside the viewset (e.g. in tests or nested
    # serializers). The comparison basis is published in help_text because it changed
    # meaning without changing type (#3574) — it was a hardcoded 1.0.
    assignee_is_overallocated = _OverallocStateField(
        OVERALLOC_TRACKED,
        source="assignee_overalloc_state",
        read_only=True,
        default=False,
        help_text=(
            "True when the units the task's owner holds on any single day across "
            "active tasks in this project exceed their capacity ON THIS PROJECT "
            "(tasks with no schedule dates count on every day). The owner is the "
            "user linked (Resource.user) to the task's FIRST assignment, the first "
            "entry of `assignments`: the `assignee`'s own assignment when there is one, "
            "else the first by resource name, then by assignment id. It is the "
            "`assignee` field only when the task has no assignment at all, and the "
            "flag is false when the first assignment's "
            "resource links to no user. The load is the TaskResource.units of "
            "resources linked to the owner via Resource.user; a task assigned to them "
            "(`assignee`) with no such row counts as full-time (1.0), see "
            "assignee_load_includes_estimate. Capacity is resolved in "
            "three steps: the roster units_override for the Resource that "
            "Resource.user links to the owner (0 included), else that Resource's "
            "max_units, else 1.0 for an owner with no Resource row at all. The "
            "owner's workspace availability baseline caps it on the days it covers, "
            "for a reader who is Scheduler or above on the project or is that owner; "
            "other readers get the flag without that cap."
        ),
    )
    assignee_load_includes_estimate = _OverallocStateField(
        OVERALLOC_WITH_ESTIMATE,
        source="assignee_overalloc_state",
        read_only=True,
        default=False,
        help_text=(
            "True only when assignee_is_overallocated is true AND an open task in "
            "this project assigned to that owner with no TaskResource row of theirs (counted "
            "at an assumed full-time 1.0 instead of a tracked figure) covers an "
            "over-capacity day. An estimated task on some other date does not set it. "
            "Always false for a row that is not overallocated (#3059)."
        ),
    )

    assignee_max_units = serializers.SerializerMethodField(
        help_text=(
            "The capacity assignee_is_overallocated measured the owner against, as a "
            "fraction of full time on this project. Null when that flag is false."
        )
    )
    assignee_max_units_source = serializers.SerializerMethodField(
        help_text=(
            "Which stored fact assignee_max_units came from. Null when "
            "assignee_is_overallocated is false."
        )
    )

    # Sprint → milestone rollup payload (ADR-0074). Populated only on milestone
    # tasks with at least one live targeting sprint; ``None`` otherwise. The
    # web Gantt and the sprint AdvancingToMilestoneCard both consume this as
    # the single source of truth for milestone progress + variance.
    milestone_rollup = serializers.SerializerMethodField()

    # Whether `duration` is a default nobody chose (#2760). Server-owned.
    duration_is_placeholder = serializers.BooleanField(
        source="has_placeholder_duration", read_only=True, help_text=DURATION_IS_PLACEHOLDER_HELP
    )

    # ── Product-backlog / PO grooming (ADR-0105) ────────────────────────────────
    # Read-only nested acceptance criteria (write via the AcceptanceCriterion endpoints).
    acceptance_criteria = AcceptanceCriterionSerializer(many=True, read_only=True)
    # Computed prioritization score under the project's active model (#922). Null when
    # inputs are incomplete — see product_backlog_services.compute_score.
    prioritization_score = serializers.SerializerMethodField()
    # Acceptance-criteria meter (DA-10/DA-14): met / total.
    criteria_met_count = serializers.SerializerMethodField()
    criteria_total = serializers.SerializerMethodField()
    # Definition-of-Ready blocker codes (#731). Empty ⇒ the story may be marked READY.
    dor_blockers = serializers.SerializerMethodField()

    # ── Structured blocker fields (ADR-0124, #1135) ─────────────────────────────
    # The team-shareable half of the blocker signal. ``blocker_type`` /
    # ``blocking_task`` / ``blocked_since`` / ``blocked_by`` are visible to every
    # project member (they are the triage signal); ``blocked_reason`` (the free
    # text declared in fields below) is gated in ``to_representation`` so only the
    # assignee + @-mentioned can read it. ``blocked_since`` / ``blocked_by`` are
    # server-stamped (read-only); ``blocker_type`` / ``blocking_task`` are writable.
    blocking_task = serializers.PrimaryKeyRelatedField(
        queryset=Task.objects.all(), required=False, allow_null=True
    )
    # Lightweight read of the soft link target so the drawer can render its label
    # without a second fetch. Null when no link is set. Avoids N+1 via the
    # ``blocking_task`` select_related on TaskViewSet.get_queryset().
    blocking_task_detail = serializers.SerializerMethodField()
    blocked_by = serializers.SerializerMethodField()
    # Whole seconds the task has been blocked (drives the "Xd Yh blocked" badge).
    # Server-owned so an MCP/headless client reads the age fact, not the web
    # re-deriving it from blocked_since.
    blocked_age_seconds = serializers.SerializerMethodField()
    # Convenience verdict: flagged blocked AND a structured type is recorded.
    is_impediment = serializers.SerializerMethodField()

    # ── Server-derived edit capabilities (ADR-0133, #1144) ──────────────────────
    # The authoritative "may this user write / delete this task" verdict for the
    # requesting user. The web client gates its drawer write controls off these
    # instead of re-deriving a parallel client rule that drifts (Scheduler,
    # Member-own, and PO-facet cases the old client rule got wrong). Both call the
    # SAME predicate the IsProjectMemberWriteOrOwn permission class enforces, so
    # declaration and enforcement can never diverge. Fail closed: ``False`` when
    # serialized without a request (nested serialization, tests).
    can_edit = serializers.SerializerMethodField()
    can_delete = serializers.SerializerMethodField()
    # Distinct from ``can_edit``: under EstimationMode.PM_ONLY a Member who may edit
    # the task still may not write its three-point estimates (ADR-0743, #2596).
    # Calls the SAME predicate the serializer guard enforces.
    can_edit_estimates = serializers.SerializerMethodField()
    # Server-derived "may the requesting user log time here" verdict (ADR-0185 §3).
    # Distinct from ``can_edit``: a Member may log against any task on a project they
    # belong to (a meeting, a colleague's task), not only their own assigned tasks.
    # Downstream UI (#1234/#1416/#1435) gates the "+ time" affordance off this,
    # replacing the 0.3 ``can_edit`` proxy. Calls the SAME predicate the CanLogTime
    # permission class enforces. Fail closed: ``False`` without a request.
    can_log_time = serializers.SerializerMethodField()
    # Server-declared sprint-sovereignty verdict (#2984). ``True`` when this task has
    # no ``planned_start``, is still BACKLOG status, and sits in a PLANNED or ACTIVE
    # sprint, so a write dating it is refused by ``_reject_dating_sprint_committed_task``
    # for every role. The Unscheduled gutter and any other client gate off this rather
    # than re-deriving the rule from sprint state, so presentation and enforcement
    # call one predicate (ADR-0133's "one rule; it is called twice").
    dates_locked_by_sprint = serializers.SerializerMethodField()
    # The start-no-earlier-than date the engine schedules this task with: its own
    # ``planned_start``, else its sprint's start (ADR-0168). Served so a client that
    # previews a move uses the server's floor instead of re-deriving it from the sprint.
    effective_start_floor = serializers.SerializerMethodField()
    # The queryset is the membership rule (see the field class); who may change it to whom
    # is role-gated in _validate_on_behalf_of_change.
    on_behalf_of = _TaskOnBehalfOfField(
        queryset=get_user_model()._default_manager.all(), required=False, allow_null=True
    )

    class Meta:
        model = Task
        extra_kwargs = {"governance_class": {"help_text": GOVERNANCE_CLASS_HELP}}
        fields = [
            "id",
            "server_version",
            "short_id",
            "short_id_display",
            "qualified_id",
            "project",
            "name",
            "assignee",
            "wbs_path",
            "status",
            # Named board lane within the status column (#2967). Writable, and
            # deliberately NOT part of `status` — see Task.board_lane.
            "board_lane",
            "duration",
            "duration_unit",
            "duration_is_placeholder",
            "amend_reason",
            "slip_reason",
            "structure_role",
            "own_status",
            "own_estimate",
            "percent_complete",
            "notes",
            "planned_start",
            "planned_finish",
            # Soft deadline (#690) — a stored date, unlike the write-only
            # ``planned_finish`` resize input above. The scheduler measures late dates
            # and float against it (ADR-1763).
            "deadline",
            "actual_start",
            "actual_finish",
            "early_start",
            "early_finish",
            "scheduled_start",
            "scheduled_finish",
            "remaining_duration",
            "late_start",
            "late_finish",
            "total_float",
            "free_float",
            "is_critical",
            "milestone_at_day_end",
            "is_milestone",
            "optimistic_duration",
            "most_likely_duration",
            "pessimistic_duration",
            "estimate_status",
            "estimate_authority",
            "baseline_start",
            "baseline_finish",
            "latest_note_at",
            "schedule_variance_days",
            "baseline_finish_variance_days",
            "spi",
            "spi_band",
            "dwell_days",
            "is_stalled",
            "is_summary",
            "is_phase",
            # Server-managed container marker (#5159): web ConversionNotice keys on it.
            "auto_container",
            "status_source",
            "status_rollup_count",
            "parent_id",
            "assignments",
            "owners",
            "labels",
            "readiness",
            "predecessor_count",
            "is_blocked",
            # Explicit human blocker (#476) — writable, distinct from the computed
            # dependency-readiness ``is_blocked`` above. Non-empty ⇒ flagged blocked.
            # ``blocked_reason`` is READ-GATED in to_representation (assignee +
            # @-mentioned only); the structured fields below are team-visible.
            "blocked_reason",
            # ADR-0124 structured blocker (#1135) — team-shareable triage signal.
            "blocker_type",
            "blocking_task",
            "blocking_task_detail",
            "blocked_since",
            "blocked_by",
            "blocked_age_seconds",
            "is_impediment",
            "linked_risks_count",
            "linked_risks_max_severity",
            "has_related_links",
            "has_recurrence",
            "recurrence_template_id",
            "external_link_summary",
            "status_changed_at",
            "priority_rank",
            "assignee_is_overallocated",
            "assignee_load_includes_estimate",
            "assignee_max_units",
            "assignee_max_units_source",
            "sprint",
            "sprint_pending",
            "story_points",
            "remaining_points",
            "is_subtask",
            "sprint_scope_changes",
            "pending_commitment_slip",
            "milestone_rollup",
            # ADR-0105 product backlog
            "type",
            "parent_epic",
            "dor",
            "sprint_rank",
            # ADR-0036 hybrid governance/delivery model (#407, writable)
            "governance_class",
            "delivery_mode",
            "parent_governance_inherited",
            # distinct per-model scoring inputs (writable)
            "business_value",
            "time_criticality",
            "risk_reduction",
            "job_size",
            "reach",
            "impact",
            "confidence",
            "effort",
            "value",
            "effort_estimate",
            # computed / nested reads
            "acceptance_criteria",
            "prioritization_score",
            "criteria_met_count",
            "criteria_total",
            "dor_blockers",
            # Server-derived edit capabilities (ADR-0133, #1144)
            "can_edit",
            "can_delete",
            # Server-derived estimate-write capability (ADR-0743, #2596)
            "can_edit_estimates",
            # Server-derived time-log capability (ADR-0185, #1258)
            "can_log_time",
            # Server-derived sprint-sovereignty date lock (#2984)
            "dates_locked_by_sprint",
            # Engine start floor: planned_start, else the sprint start (ADR-0168)
            "effective_start_floor",
            # Per-task custom-field values (#2143) — flat {field_id: value} map.
            "custom_fields",
            # Seed provenance (ADR-0786, #2730). All read-only and server-owned.
            "source_kind",
            "source_id",
            "source_version",
            "seeded_at",
            "edited_at",
            "is_untouched_seed",
            "is_deletable_untouched_seed",
            # Agent-task fields (ADR-1485 child 14). Write rules: _validate_agent_task_fields.
            "executor_kind",
            "agent_state",
            "agent_refusal_reason",
            "on_behalf_of",
        ]
        read_only_fields = [
            "id",
            "server_version",
            "short_id",
            "short_id_display",
            "qualified_id",
            "early_start",
            "early_finish",
            "scheduled_start",
            "scheduled_finish",
            "remaining_duration",
            "late_start",
            "late_finish",
            "total_float",
            "free_float",
            "is_critical",
            "milestone_at_day_end",
            "baseline_start",
            "baseline_finish",
            "latest_note_at",
            "schedule_variance_days",
            "baseline_finish_variance_days",
            "spi",
            "spi_band",
            "dwell_days",
            "is_stalled",
            "is_summary",
            "is_phase",
            "auto_container",
            "status_source",
            "status_rollup_count",
            # Shadow values are SERVER-managed (#2950): the server parks them when a
            # row gains its first child and restores them when it loses the last. A
            # writable own_estimate would let a client resurrect a stale number over a
            # live rollup, which is the data loss this field exists to prevent.
            "own_status",
            "own_estimate",
            "parent_id",
            "assignments",
            "labels",
            "readiness",
            "predecessor_count",
            "is_blocked",
            # ADR-0743 / #2585: the WBS tree is server-managed. A writable
            # ``wbs_path`` let any Member who may PATCH their own assigned task
            # relocate it anywhere in the tree, bypassing all three create-time
            # placement guards in ``_resolve_create_parent`` (milestone-has-no-
            # children, depth-1, phase-vs-subtask) — none of which is reachable
            # from PATCH. Because the descendant probes are ltree PREFIX queries, a
            # forged path also lets a later delete tombstone a subtree the caller
            # never owned, and can flip is_summary/is_phase and corrupt rollups.
            # ``is_subtask`` carries the same depth-1 and phase invariants; the
            # create path reads it from ``request.data`` and passes it as a
            # ``save()`` kwarg, so it needs no writable declaration here.
            # Declaring both read-only closes the REST path *and* the sync upload,
            # which reuses this serializer (sync/upload.py) — one rule, one site.
            "wbs_path",
            "is_subtask",
            # Derived state, not a client toggle: it records whether this task
            # inherited its governance from its parent, so a client value can
            # contradict ``governance_class``. It is readable by every project
            # member — both its current value here and, since #3306, its transitions
            # on the task history feed when it moves on its own (it stays out of the
            # diff alongside a ``governance_class`` change, which already says the
            # same thing). Read-only is about who may *set* it, not who may see it.
            "parent_governance_inherited",
            # ADR-0124: blocked_since / blocked_by / age / impediment verdict are
            # server-stamped or derived — read-only. blocker_type / blocking_task
            # stay writable (the contributor sets them).
            "blocked_since",
            "blocked_by",
            "blocking_task_detail",
            "blocked_age_seconds",
            "is_impediment",
            "linked_risks_count",
            "linked_risks_max_severity",
            "has_related_links",
            "has_recurrence",
            "recurrence_template_id",
            "external_link_summary",
            "status_changed_at",
            "assignee_is_overallocated",
            "assignee_load_includes_estimate",
            "assignee_max_units",
            "assignee_max_units_source",
            # Seed provenance (ADR-0786 §5) — server-owned, and read-only for a
            # sharper reason than "the server writes it". A client that could set
            # ``edited_at`` could make a row it never touched survive B4's sweep;
            # one that could *clear* it could make the sweep delete a row it had
            # edited. ``seeded_at`` / ``source_*`` are equally server-owned:
            # provenance a caller asserts about itself is not provenance. This
            # serializer is reused by the offline sync upload (sync/upload.py), so
            # declaring it here closes the REST path and the sync path together.
            "source_kind",
            "source_id",
            "source_version",
            "seeded_at",
            "edited_at",
            "is_untouched_seed",
            "is_deletable_untouched_seed",
            # ADR-0102: only the accept/reject services may change this — never a
            # client PATCH (so a contributor cannot self-accept by writing it).
            "sprint_pending",
            # ADR-0032: the value is owned by the server. It is set to pending by
            # _apply_estimate_governance when PERT durations are written, and only
            # the Scheduler-gated approve-estimates action may raise it to accepted.
            # Writable here, an assignee could self-approve their own estimate with a
            # bare PATCH — the governance hook fires only on a PERT co-write, so it
            # never saw that payload (#2570).
            "estimate_status",
            "estimate_authority",
            "sprint_scope_changes",
            "pending_commitment_slip",
            "milestone_rollup",
            # Computed product-backlog reads (the writable backing fields type /
            # parent_epic / dor / sprint_rank / scoring inputs stay editable; acceptance
            # criteria are written via the AcceptanceCriterion endpoints).
            "acceptance_criteria",
            "prioritization_score",
            "criteria_met_count",
            "criteria_total",
            "dor_blockers",
            "custom_fields",
        ]

    def _owner_capacity(self, task: Task) -> EffectiveCapacity | None:
        """The denominator behind a true ``assignee_is_overallocated``, else ``None``.

        Only a flagged row resolves one. The task list is the hottest read there is,
        and a second per-row capacity subquery would be paid by every row to explain
        the few that are over; instead the first flagged row of a project loads that
        project's people once, cached in the serializer context for the whole page.
        """
        state = getattr(task, "assignee_overalloc_state", None) or OVERALLOC_NONE
        if state == OVERALLOC_NONE:
            return None
        # ``context`` is typed as a read-only Mapping; DRF hands every child the root's dict.
        cache = cast("dict[str, Any]", self.context).setdefault("_owner_capacities", {})
        if task.project_id not in cache:
            cache[task.project_id] = project_user_capacities(task.project_id)
        profile: CapacityProfile | None = cache[task.project_id].get(_owner_user_id(task))
        if profile is None:
            return resolve_capacity(None, None)
        return profile.capped if state >= OVERALLOC_BASELINE_RADIX else profile.base

    @extend_schema_field({**DECIMAL_STRING_SCHEMA, "nullable": True})
    def get_assignee_max_units(self, obj: Task) -> str | None:
        capacity = self._owner_capacity(obj)
        return None if capacity is None else f"{capacity.units:.2f}"

    @extend_schema_field(serializers.ChoiceField(choices=CapacitySource.choices, allow_null=True))
    def get_assignee_max_units_source(self, obj: Task) -> str | None:
        capacity = self._owner_capacity(obj)
        return None if capacity is None else capacity.source.value

    def _get_caller_role(self, project: Project | None) -> int | None:
        """Resolve the caller's project role, checking context before hitting the DB.

        Bulk operations pass ``caller_role`` in serializer context to avoid one
        ``ProjectMembership`` query per task. Single-object views fall back to a
        fresh query via the request user.
        """
        if "caller_role" in self.context:
            return int(self.context["caller_role"])
        request = self.context.get("request")
        user = getattr(request, "user", None) if request else None
        if user is None or not getattr(user, "is_authenticated", False) or project is None:
            return None
        return (
            # `is_deleted=False` is load-bearing, not defensive tidying (#3386). The
            # `(project, user)` unique constraint is unconditional, so revocation —
            # a soft delete — leaves the row in place with its role ordinal intact,
            # and without this filter a revoked Admin keeps passing every role gate
            # that reads this method. `_membership_role` in apps.access.permissions
            # answers the same question and has always filtered it; the two must not
            # disagree about who is a member.
            ProjectMembership.objects.filter(
                project=project, project__is_deleted=False, user=user, is_deleted=False
            )
            .values_list("role", flat=True)
            .first()
        )

    def get_status_source(self, obj: Any) -> str:
        """'derived' | 'none' | 'committed' — see the field comment (#3531)."""
        from trueppm_api.apps.projects.models import StructureRole

        if getattr(obj, "is_phase", False):
            return "derived"
        if getattr(obj, "structure_role", None) == StructureRole.CONTAINER:
            return "none"
        return "committed"

    def _instance_is_phase(self) -> bool:
        """Is the instance under update a *phase* (ADR-0293)?

        A phase is a non-subtask task that has at least one structural (non-subtask)
        child. Uses a direct ltree child-existence query rather than the ``is_phase``
        annotation, because ``validate`` may run on an instance loaded without that
        annotation (a bare PATCH). Delegates to the shared ``task_is_phase`` probe so
        every phase lock (here and in time-tracking) shares one definition. Returns
        False on create (no instance).
        """
        if self.instance is None:
            return False
        from trueppm_api.apps.projects.models import task_is_phase

        return task_is_phase(self.instance)

    def _reject_contradicted_structure_role(self, attrs: dict[str, Any]) -> None:
        """Refuse a declared role the tree already disproves (#2950).

        Declaring ``work`` on a row that has structural children is the one
        contradiction the server must not silently accept: the derived fact wins
        for every computation, so storing the declaration would leave the row
        rendering as a task while every rollup treats it as a phase — which is
        the exact lane-versus-card split ADR-0843 exists to end.

        Raises ``409`` with the derived fact rather than ``400``: the payload is
        valid, the *tree* is what makes it impossible, and the caller can act on
        the response without a second round trip.
        """
        from trueppm_api.apps.projects.models import StructureRole, task_is_phase

        declared = attrs.get("structure_role")
        if declared != StructureRole.WORK or self.instance is None:
            return
        if not task_is_phase(self.instance):
            return
        # Strings only. DRF wraps every value in an exception detail as an
        # ``ErrorDetail`` (a str subclass), so a boolean here would reach an
        # integrator as ``"True"`` rather than ``true`` — a field that lies about
        # its own type is worse than one that is absent. ``structure_role``
        # already states the derived fact.
        raise StructureRoleConflict(
            {
                "detail": (
                    "This row has work under it, so it is a phase. Move or delete "
                    "its children first, or declare it a container."
                ),
                "code": "structure_role_contradicted",
                "structure_role": StructureRole.CONTAINER,
            }
        )

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        """Enforce the milestone invariant and progress-anchor gate.

        Milestone invariant (#1773): the three encodings of "this is a milestone"
        are coupled into one canonical state — ``is_milestone`` is True **iff**
        ``delivery_mode='milestone'`` **iff** ``duration=0``. Milestones are
        single-point gates (permits, inspections, sprint reviews, contract dates).
        Whichever signal the caller sends is authoritative; the others are synced
        to match (sending ``is_milestone`` and ``delivery_mode`` with conflicting
        values is rejected). This coupling is enforced here so the DB can never
        hold a half-milestone that the rollup SQL (keys on ``delivery_mode``) and
        the CPM/sprint code (key on ``is_milestone``) would disagree about.

        On partial updates the resulting state is computed from instance + attrs
        so toggling is_milestone=True without sending duration still zeroes it,
        and editing duration on an existing milestone gets clamped back to zero.
        Un-flagging a milestone that a live sprint still targets is rejected.

        Sprint cross-project ownership: the sprint assigned to a task must
        belong to the same project as the task. Validated at the serializer
        level because the Sprint FK queryset is intentionally not project-scoped
        at the field level (the viewset scopes access via project membership).

        Progress-anchor gate (ADR-0057 Q5): percent_complete > 0 requires
        either planned_start or a sprint assignment. ADMIN+ users are exempt
        so project managers can correct imported or manually-entered data.
        """
        # Read before the helpers below, which put a `duration` of their own in `attrs`
        # (a milestone's zero, an un-flagged milestone's default).
        self._caller_sent_duration = "duration" in attrs or attrs.get("planned_finish") is not None
        self._reject_contradicted_structure_role(attrs)
        # Each guard is an independent read/mutation of ``attrs`` with no shared
        # local state, so this method decomposes into focused helpers that run in
        # the original order (#2081 — this was a 118-complexity single block). The
        # only value threaded between helpers is the post-coupling milestone state,
        # which pins duration to zero and is reused to skip the planned_finish
        # duration derivation for milestones.
        self._validate_project_immutable(attrs)
        self._reject_direct_priority_rank_write(attrs)
        self._reconcile_milestone_signals(attrs)
        self._resolve_classification_defaults(attrs)
        is_milestone = attrs.get(
            "is_milestone",
            self.instance.is_milestone if self.instance is not None else False,
        )
        if is_milestone:
            attrs["duration"] = 0
        else:
            self._enforce_zero_duration_is_a_milestone(attrs)
        self._reject_milestone_unflag_with_live_sprint(attrs)
        # Must precede ``_resolve_planned_finish_duration``: that helper pops the
        # write-only ``planned_finish`` key this guard inspects.
        self._reject_dating_sprint_committed_task(attrs)
        self._resolve_planned_finish_duration(attrs, is_milestone=is_milestone)
        self._validate_sprint_project_ownership(attrs)
        self._validate_blocking_task(attrs)
        self._validate_agent_task_fields(attrs)
        self._reject_pending_sprint_relink(attrs)
        self._reject_status_change_on_closed_sprint(attrs)
        self._evaluate_sprint_guardrails(attrs)
        self._enforce_progress_anchor(attrs)
        self._enforce_milestone_rollup_lock(attrs)
        self._enforce_summary_percent_lock(attrs)
        self._enforce_phase_rollup_locks(attrs)
        self._enforce_project_span(attrs)
        self._validate_three_point_order(attrs)
        self._validate_actual_dates(attrs)
        self._validate_estimate_write_permitted(attrs)
        self._validate_product_backlog(attrs)
        self._validate_board_lane(attrs)
        self._resolve_owners(attrs)

        return attrs

    def _reject_unconfigured_lane(self, attrs: dict[str, Any], lane: str, new_status: Any) -> None:
        """Reject a lane key the card's destination column does not configure.

        Split from :meth:`_validate_board_lane` so that method stays the cheap
        "does this write touch the lane axis at all" gate. Everything here runs
        only once a non-empty lane key is actually being written, and it either
        returns or raises — it hands no decision back to its caller, so the two
        halves stay independently readable.

        Raises:
            serializers.ValidationError: the destination project or status cannot
                be resolved, or ``lane`` is not configured on that column.
        """
        effective_status = new_status or (self.instance.status if self.instance else None)
        project = attrs.get("project") or (self.instance.project if self.instance else None)
        if project is None or effective_status is None:
            raise serializers.ValidationError(
                {"board_lane": "Cannot resolve a board lane without a project and status."}
            )

        config = BoardColumnConfig.objects.filter(project=project).values_list("columns", flat=True)
        columns = next(iter(config), None) or _DEFAULT_COLUMNS
        allowed = board_lane_keys_by_status(columns).get(str(effective_status), [])
        if lane not in allowed:
            raise serializers.ValidationError(
                {
                    "board_lane": (
                        f"{lane!r} is not a configured lane of the "
                        f"{effective_status} column on this project."
                    )
                }
            )

    def _validate_board_lane(self, attrs: dict[str, Any]) -> None:
        """Bind ``board_lane`` to a lane configured for the card's *effective* status (#2967).

        Two rules, both about keeping the second axis honest:

        1. A lane key must exist in the project's ``BoardColumnConfig`` under the
           status this write leaves the task in. Rejecting an unknown key at the
           write boundary is what stops the board accumulating orphan lanes that
           only ever render as "somewhere in the first lane".
        2. A status change **clears** the lane unless the payload names a new one.
           Lane keys are project-unique but each belongs to exactly one column, so
           a card carried into another column has no lane there — leaving the old
           key would resurrect it if the card ever moved back.

        The config read is skipped entirely unless one of those two situations
        applies, so an ordinary task PATCH costs no extra query.
        """
        lane_sent = "board_lane" in attrs
        new_status = attrs.get("status")
        status_changed = (
            new_status is not None
            and self.instance is not None
            and new_status != self.instance.status
        )
        if not lane_sent and not status_changed:
            return

        if status_changed and not lane_sent:
            # Only worth a write when there is something to clear.
            if self.instance is not None and self.instance.board_lane:
                attrs["board_lane"] = ""
            return

        lane = (attrs.get("board_lane") or "").strip()
        attrs["board_lane"] = lane
        if not lane:
            return

        self._reject_unconfigured_lane(attrs, lane, new_status)

    def _request_user(self) -> Any:
        """The acting user for the inline-owner audit row, or None outside a request."""
        request = self.context.get("request")
        user = getattr(request, "user", None) if request else None
        return user if user is not None and getattr(user, "is_authenticated", False) else None

    def _resolve_owners(self, attrs: dict[str, Any]) -> None:
        """Resolve inline ``owners`` ids against the project's roster (ADR-0774 §3).

        Runs in ``validate`` rather than ``validate_owners`` because it needs the
        destination project, which on create arrives in the same payload and on update
        comes from the instance — neither is visible to a per-field validator.

        Scoping is the security property, not a convenience: ``Resource`` is a
        workspace-**global** library, so resolving an id against it would let a caller
        holding write on one project bind an assignment to a person who is a member of
        none of theirs. The roster (``ProjectResource``) is the membership index that
        stops it. An id outside it is a field error — never a silent drop, which is the
        failure mode this whole issue exists to close.

        Replaces each entry's raw UUID with the ``Resource`` instance so
        ``apply_task_owners`` does not re-query.
        """
        owners: list[dict[str, Any]] | None = attrs.get("owners")
        if not owners:
            return

        project = attrs.get("project") or (self.instance.project if self.instance else None)
        if project is None:
            raise serializers.ValidationError(
                {"owners": "Cannot resolve owners without a project."}
            )

        # A summary task rolls up from its children, so a direct assignment on it is
        # ambiguous (ADR-0024) — the same rule TaskResourceViewSet enforces, shared via
        # one helper so the two paths cannot drift. A create is never a summary (it has
        # no children yet), so this only ever fires on update.
        if self.instance is not None and task_is_summary(self.instance):
            raise serializers.ValidationError(
                {"owners": "Cannot assign resources to a summary task."}
            )

        rostered = rostered_resource_ids(project)
        requested = [str(o["resource"]) for o in owners]
        unknown = [rid for rid in requested if rid not in rostered]
        if unknown:
            raise serializers.ValidationError(
                {
                    "owners": (
                        f"Not on this project's resource roster: {', '.join(sorted(unknown))}."
                    )
                }
            )

        by_id = {str(r.pk): r for r in Resource.objects.filter(pk__in=requested)}
        for owner in owners:
            owner["resource"] = by_id[str(owner["resource"])]

    #: The three PERT inputs ``EstimationMode`` governs. Kept beside the guard that
    #: reads it so the two cannot drift.
    # Set by ``validate``; see ``_clear_placeholder_duration``.
    _caller_sent_duration: bool = False
    _PERT_FIELDS = frozenset(
        {"optimistic_duration", "most_likely_duration", "pessimistic_duration"}
    )

    def _validate_estimate_write_permitted(self, attrs: dict[str, Any]) -> None:
        """#2596: enforce ``EstimationMode.PM_ONLY`` server-side (ADR-0743).

        ``PM_ONLY`` was documented as a role restriction and enforced **only** in the
        browser (``EstimatesTab.tsx`` disables the inputs). A disabled input is not an
        authorization control, so a Member assignee could PATCH the PERT fields the
        mode exists to forbid.

        The damage is worse than a plain unauthorized write. Under
        ``SUGGEST_APPROVE`` such a write at least lands ``pending`` and Monte Carlo
        withholds it. Under ``PM_ONLY`` that gate is inert (``suggest_approve`` is
        False) and :meth:`_apply_estimate_governance` stamps ``estimate_status =
        None``, which reads as *not tracked / not applicable* — i.e. fully trusted.
        The unauthorized estimate therefore fed P50/P80/P95 looking **more**
        trustworthy than one submitted through the sanctioned flow.

        Enforced in ``validate`` rather than a ``perform_update`` hook for the reason
        :meth:`_apply_estimate_governance` documents about ``estimate_status``: a
        co-write hook fires only when a PERT field arrives *alongside* something
        else, so a payload carrying one alone sails past it (#2570). ``validate``
        sees every payload, on **create and update alike** — guarding only update
        would leave the create path open, which is the same one-path-covered defect
        class this change exists to close.

        Raises:
            PermissionDenied: caller is below ``Role.ADMIN`` on a ``PM_ONLY``
                project and the payload carries a PERT field.
        """
        from rest_framework.exceptions import PermissionDenied

        if not self._PERT_FIELDS & set(attrs):
            return

        # On create there is no instance, so the project comes from the payload.
        project = attrs.get("project") or (
            self.instance.project if self.instance is not None else None
        )
        if project is None or project.estimation_mode != EstimationMode.PM_ONLY:
            return

        # Prefer the shared predicate so client and server read one rule (ADR-0133),
        # but fall back to the context-cached role when there is no request (bulk
        # importers, management commands) so this stays query-free on that path.
        request = self.context.get("request")
        if request is not None:
            from trueppm_api.apps.access.permissions import can_user_write_estimates

            permitted = can_user_write_estimates(request, project)
        else:
            role = self._get_caller_role(project)
            permitted = role is not None and role >= Role.ADMIN

        if not permitted:
            raise PermissionDenied(
                "This project restricts estimates to the Project Manager. "
                "You can view estimates but not change them."
            )

    def _reject_direct_priority_rank_write(self, attrs: dict[str, Any]) -> None:
        """ADR-0217 section 2: an update that *changes* ``priority_rank`` is refused.

        Rank is computed server-side under a row lock by ``POST /tasks/{id}/reorder``;
        a client-computed value written through any update path (REST PATCH/PUT, sync
        upload, bulk edit) would reintroduce the crisscross that endpoint exists to
        prevent. Living in the serializer means no path can bypass it. Creation
        (``instance is None``) still accepts an initial rank, and a body that merely
        echoes the current rank (a full PUT of a fetched row) is not a reorder.
        """
        if self.instance is None or "priority_rank" not in attrs:
            return
        if attrs["priority_rank"] != self.instance.priority_rank:
            raise PriorityRankDirectWriteError

    def _validate_project_immutable(self, attrs: dict[str, Any]) -> None:
        """#1711 BOLA guard: the writable ``project`` FK must not relocate a task.

        ``perform_update`` re-checks object permissions only against the task's
        *current* project, so without this a member of project A could PATCH
        ``project`` to a project B they cannot see (a cross-project write-IDOR).
        Tasks never legitimately change project via this endpoint — mirrors
        ``AcceptanceCriterionSerializer.validate()``.
        """
        if (
            self.instance is not None
            and "project" in attrs
            and attrs["project"].pk != self.instance.project_id
        ):
            raise serializers.ValidationError(
                {"project": "A task cannot be moved to another project."}
            )

    def _reconcile_milestone_signals(self, attrs: dict[str, Any]) -> None:
        """Milestone signal coupling (#1773): keep is_milestone ⟺ delivery_mode.

        ``is_milestone`` and ``delivery_mode='milestone'`` are two encodings of the
        same fact, but they were independently writable, so a task could carry one
        without the other — and different consumers key off different signals (the
        rollup SQL weights on ``delivery_mode``; sprint targeting and CPM key on
        ``is_milestone``). Reconcile them so the DB can only hold the coupled state.
        Whichever signal the caller sent is authoritative and the other is synced to
        match; sending both with conflicting values is rejected.
        """
        im_sent = "is_milestone" in attrs
        dm_sent = "delivery_mode" in attrs
        cur_dm = (
            self.instance.delivery_mode if self.instance is not None else DeliveryMode.WATERFALL
        )
        if im_sent and dm_sent:
            if bool(attrs["is_milestone"]) != (attrs["delivery_mode"] == DeliveryMode.MILESTONE):
                raise serializers.ValidationError(
                    {
                        "is_milestone": serializers.ErrorDetail(
                            "is_milestone and delivery_mode='milestone' must agree — "
                            "a milestone is a task with delivery_mode 'milestone'.",
                            code="milestone_signal_conflict",
                        )
                    }
                )
        elif im_sent:
            # is_milestone drives delivery_mode.
            if attrs["is_milestone"]:
                attrs["delivery_mode"] = DeliveryMode.MILESTONE
            elif cur_dm == DeliveryMode.MILESTONE:
                # Un-milestoning: fall back to the model-default delivery mode
                # rather than leaving a stale 'milestone' mode behind.
                attrs["delivery_mode"] = DeliveryMode.WATERFALL
        elif dm_sent:
            # delivery_mode drives is_milestone.
            attrs["is_milestone"] = attrs["delivery_mode"] == DeliveryMode.MILESTONE

    def _resolve_classification_defaults(self, attrs: dict[str, Any]) -> None:
        """Default an omitted governance_class/delivery_mode from the project (#2667).

        Create-only: a task's ``governance_class``/``delivery_mode`` model defaults
        (``FLOW`` / ``WATERFALL``) apply to every project regardless of its own
        resolved methodology, opening a Waterfall project's new task on an agile
        governance overlay while defaulting an Agile project's task to a delivery
        mode that never engages point-burndown rollup or agile-aware Monte Carlo.
        This resolves the project-aware default instead — but only for a field the
        caller left out of the payload entirely; an explicit value (including a
        client that still sends the literal model default) always wins, on create
        and update alike, so the documented hybrid seam (one project deliberately
        holding tasks across delivery modes/governance classes) is untouched and no
        existing task's stored value is ever coerced by a later methodology change.

        Runs after :meth:`_reconcile_milestone_signals` so a milestone create
        (which sets ``delivery_mode='milestone'`` from ``is_milestone`` alone,
        with the classification group omitted client-side) is not overridden here
        — this only fills in what neither the caller nor the milestone coupling
        already set. Web/mobile/MCP all get the same default because it lives
        here rather than in any one client (API-first).
        """
        if self.instance is not None:
            return
        missing = {"governance_class", "delivery_mode"} - set(attrs)
        if not missing:
            return
        project = attrs.get("project")
        if project is None:
            return

        from trueppm_api.apps.projects.task_classification_defaults import (
            resolve_default_classification,
        )

        governance_default, delivery_default = resolve_default_classification(project)
        attrs.setdefault("governance_class", governance_default)
        attrs.setdefault("delivery_mode", delivery_default)

    def _enforce_zero_duration_is_a_milestone(self, attrs: dict[str, Any]) -> None:
        """Close ADR-0325's invariant upward: no zero-duration work rows (#3265).

        ADR-0325 states one canonical state — ``is_milestone`` iff
        ``delivery_mode='milestone'`` iff ``duration=0`` — and claims the DB can
        only hold it. Its normalization was **one-directional**:
        :meth:`_reconcile_milestone_signals` reconciles the two *flags* against
        each other, and the milestone state then forces ``duration = 0``. Nothing
        inferred the flags from a bare ``duration``. So ``PATCH {"duration": 0}``
        on a work row landed exactly the state the ADR says cannot exist, and every
        consumer that keys on ``is_milestone`` — the outline glyph and date
        treatment, ``outlineDrag``'s gate refusals, the Board, CPM, sprint rollup —
        read it as work with no duration.

        **Scope: an edit that destroys an existing estimate, not every zero.**
        ADR-0325's "iff" reads as though no zero-duration non-milestone row may
        ever exist. The product contradicts that in two deliberate places, both
        verified against a live request rather than read off the code: the Board's
        backlog quick-capture mints an intake idea at ``duration: 0`` because it
        is *not scheduled work yet*, and "Add phase" mints a container at
        ``duration: 0`` because a phase's duration rolls up from its children
        (``BoardView.handleQuickCaptureBacklog`` / ``handleAddPhase``). Refusing
        every zero 400s both. So the invariant that consumers actually depend on
        is narrower than the ADR's wording, and it is the one #3256 broke: a write
        that **takes an estimate away** must say what the row became.

        Three situations, three answers, because the caller asserted different
        things:

        * **A write zeroes a duration that is currently non-zero, on a row that
          is not becoming a milestone.** Refuse, with the stable code
          ``zero_duration_not_milestone``. This is exactly #3256: a caller sent
          ``duration: 0``, meant "make this a gate", and got a work row with its
          estimate silently destroyed. Refuse rather than infer — inference is
          friendlier to importers and would have made that bug invisible instead
          of loud, one level down. The hole is open to every caller, not just the
          one that fell in: the MCP write tools, ``tasks/bulk/``, and any
          integrator against the documented v1 API.
        * **A create, or an edit of a row already at zero.** Allowed. Nothing is
          destroyed, and this is the intake/phase case above. A row that is zero
          and not a milestone is legal — it just cannot be *made* that way by
          discarding an estimate.
        * **The caller un-flagged a milestone and said nothing about duration.**
          The row's stored duration is 0 because it *was* a gate, so leaving it
          lands a former gate masquerading as unestimated work. Default to the
          model's ``duration`` default: the caller asserted "no longer a
          milestone" and asserted nothing about the estimate, and refusing would
          make un-flagging impossible without guessing a number.

        Deliberately **not** a database constraint. ``AddConstraint`` validates
        against every existing row and migrations run on container start, so one
        legacy zero-duration work row would be an upgrade crash-loop rather than a
        failed deploy. Serializer-level validation leaves such rows readable and
        editable — this fires only on the write that removes the estimate.
        """
        if attrs.get("duration") == 0 and self.instance is not None and self.instance.duration != 0:
            raise ZeroDurationNotMilestoneError
        # Un-flagging: the stored 0 is the gate's, and nothing else in this write
        # replaces it. Keyed on `attrs`, not the instance — a caller who sent a
        # duration alongside the un-flag has already been handled above.
        if (
            "duration" not in attrs
            and self.instance is not None
            and self.instance.is_milestone
            and self.instance.duration == 0
        ):
            attrs["duration"] = Task._meta.get_field("duration").default

    def _reject_milestone_unflag_with_live_sprint(self, attrs: dict[str, Any]) -> None:
        """Block un-flagging a milestone that a live sprint still targets (#1773).

        ``Sprint.target_milestone`` requires its task be a milestone (enforced at
        bind time), and its rollup filters on ``is_milestone=True`` — silently
        dropping the flag would leave a dangling FK and make the sprint's milestone
        rollup vanish. Mirror the percent-lock probe/error-code style.
        """
        if (
            self.instance is not None
            and self.instance.is_milestone
            and attrs.get("is_milestone") is False
        ):
            from trueppm_api.apps.projects.models import Sprint

            has_live_targeting_sprint = Sprint.objects.filter(
                target_milestone_id=self.instance.pk, is_deleted=False
            ).exists()
            if has_live_targeting_sprint:
                raise serializers.ValidationError(
                    {
                        "is_milestone": serializers.ErrorDetail(
                            "This milestone is targeted by an active sprint — unlink or "
                            "close the sprint before removing its milestone flag.",
                            code="milestone_targeted_by_sprint",
                        )
                    }
                )

    def _resolve_planned_finish_duration(
        self, attrs: dict[str, Any], *, is_milestone: bool
    ) -> None:
        """#951: resolve a target finish date into a working-day duration.

        The web Gantt resize sends ``planned_finish`` (the date the user dropped the
        bar's right edge on) and the server derives ``duration`` from the project
        calendar, so the committed value skips non-working days instead of counting
        raw calendar days. ``planned_finish`` is never persisted (it is not a model
        field) — pop it regardless of branch. Milestones keep their pinned
        ``duration = 0`` and ignore it.
        """
        planned_finish = attrs.pop("planned_finish", None)
        if planned_finish is not None and not is_milestone:
            from trueppm_api.apps.projects.services import project_working_day_duration

            # Count on the CPM ``early_start`` — the REMAINING-work start since
            # ADR-0752, and what ``duration`` combines with to produce
            # ``early_finish``. ``early_start >= planned_start`` always holds, so a
            # task scheduled purely by CPM (null ``planned_start``) still resolves.
            # A planned_start sent in the same request (combined move) takes
            # precedence; the committed planned_start is the last fallback.
            sent_start = attrs.get("planned_start")
            eff_start = sent_start
            if eff_start is None and self.instance is not None:
                eff_start = self.instance.early_start or self.instance.planned_start
            if eff_start is None:
                raise serializers.ValidationError(
                    {"planned_finish": "Cannot derive a duration without a start date."}
                )
            if planned_finish < eff_start:
                raise serializers.ValidationError(
                    {"planned_finish": "Finish date must be on or after the start date."}
                )
            # Bound the span before the day-by-day working-day count. An
            # unbounded finish date would make the count burn CPU (a single
            # ``9999`` finish is ~2.9M iterations holding the request's worker +
            # DB transaction — an authenticated DoS) so reject an absurd span
            # rather than loop. A single task spanning >100 years is nonsensical.
            if (planned_finish - eff_start).days > MAX_TASK_SPAN_DAYS:
                raise serializers.ValidationError(
                    {"planned_finish": "Finish date is too far from the start date."}
                )
            # The composed calendar (#4170), not ``project.calendar``'s mask: CPM lays
            # the duration on the composed one, so counting on anything else lands
            # the finish off the handle whenever a holiday or layer is in the span.
            calendar = self._composed_calendar_for(attrs)
            to_handle = project_working_day_duration(
                eff_start, planned_finish, None, calendar=calendar
            )
            instance = self.instance
            if (
                sent_start is None
                and instance is not None
                and instance.early_start is not None
                and instance.early_finish is not None
                and instance.actual_finish is None
                and (instance.percent_complete or 0) < 100
                and (instance.actual_start is not None or (instance.percent_complete or 0) > 0)
            ):
                # An in-progress task (#4896, decided 2026-12-06): move the finish
                # by the working days the handle moved. ``duration`` is the WHOLE
                # estimate and CPM lays only ``duration - elapsed(duration, pct)``
                # from ``early_start`` (``_effective_duration_days``), so storing
                # the count ``early_start..handle`` as the duration subtracted the
                # elapsed days a second time and the finish landed short. The web's
                # resize preview (the worker's ``applyResize``) and commit popover
                # (``resizedDurationDays``) apply the same delta.
                #
                # Exact only while ``elapsed`` is unchanged: the engine recomputes
                # it from the NEW duration at the same percent
                # (``_elapsed_working_days``, at integer percents ``D * pct // 100``),
                # so the finish lands on the handle iff ``elapsed(D_new, pct) ==
                # elapsed(D_old, pct)`` — e.g. D 10 -> 12 at 40% (4 and 4). Otherwise
                # an extension lands ``elapsed(D_new) - elapsed(D_old)`` working days
                # short of the handle (a shortening that many past it): about ``pct``
                # percent of the change, not only a rounding day.
                to_current = project_working_day_duration(
                    instance.early_start, instance.early_finish, None, calendar=calendar
                )
                attrs["duration"] = max(1, instance.duration + to_handle - to_current)
            else:
                # Not started (or a combined move): the count from the start IS the
                # duration — the span start and ``early_start`` are the same day.
                attrs["duration"] = max(1, to_handle)

    def _composed_calendar_for(self, attrs: dict[str, Any]) -> Any:
        """The project's composed scheduler calendar, memoized for this request.

        Composing costs several queries (applied calendars, layers, exceptions,
        the workspace tier). A bulk edit (``task_bulk``) or a sync upload applies up
        to hundreds of rows through a fresh ``TaskSerializer`` each, all in one
        request, so the cache lives on the underlying ``HttpRequest`` — the one
        object every row's context shares — keyed by project id. Nothing in a task
        write changes a calendar, so one composition is valid for the whole request.
        Keyed on the project id, and the ``Project`` row is loaded only on a miss, so
        a cached row costs no query at all. No request falls back to composing
        directly; no project at all yields the Mon–Fri default.
        """
        from trueppm_scheduler.models import Calendar as SchedCalendar

        from trueppm_api.apps.scheduling.calendars import compose_project_calendar

        project_id = self._task_project_id_from(attrs)
        if project_id is None:
            return SchedCalendar()

        def _compose() -> Any:
            project = attrs.get("project") if self.instance is None else None
            if project is None:
                project = Project.objects.get(pk=project_id)
            return compose_project_calendar(project)

        request = self.context.get("request")
        holder = getattr(request, "_request", request)
        if holder is None:
            return _compose()
        cache: dict[str, Any] | None = getattr(holder, "_trueppm_composed_calendars", None)
        if cache is None:
            cache = {}
            holder._trueppm_composed_calendars = cache
        key = str(project_id)
        if key not in cache:
            cache[key] = _compose()
        return cache[key]

    def _task_project_id_from(self, attrs: dict[str, Any]) -> Any:
        """The task's project id — from the instance on update, ``attrs`` on create."""
        return (
            self.instance.project_id
            if self.instance is not None
            else getattr(attrs.get("project"), "pk", None)
        )

    def _validate_sprint_project_ownership(self, attrs: dict[str, Any]) -> None:
        """The sprint assigned to a task must belong to the task's project.

        Validated here because the Sprint FK queryset is intentionally not
        project-scoped at the field level (the viewset scopes access via project
        membership).
        """
        sprint = attrs.get("sprint")
        if "sprint" in attrs and sprint is not None:
            task_project_id = self._task_project_id_from(attrs)
            if task_project_id is not None and str(sprint.project_id) != str(task_project_id):
                raise serializers.ValidationError(
                    {"sprint": "Sprint does not belong to this project."}
                )

    def _validate_blocking_task(self, attrs: dict[str, Any]) -> None:
        """ADR-0124 (#1135): the soft ``blocking_task`` link stays in-project.

        It may not point at the task itself. Validated here because the FK queryset
        is intentionally not project-scoped at the field level (a project-scoped
        queryset would need the project from the instance, which
        ``PrimaryKeyRelatedField`` cannot reach). A cross-project soft link would
        let a contributor reference work they may not be able to read.
        """
        blocking_task = attrs.get("blocking_task")
        if "blocking_task" in attrs and blocking_task is not None:
            task_project_id = self._task_project_id_from(attrs)
            if self.instance is not None and str(blocking_task.pk) == str(self.instance.pk):
                raise serializers.ValidationError(
                    {"blocking_task": "A task cannot be marked as blocking itself."}
                )
            if task_project_id is not None and str(blocking_task.project_id) != str(
                task_project_id
            ):
                raise serializers.ValidationError(
                    {"blocking_task": "The blocking task must belong to the same project."}
                )

    def assignable_users(self) -> Any:
        """Users this write may name as ``assignee`` or ``on_behalf_of`` (#684, #4596, #5003).

        Active accounts holding a live ``ProjectMembership`` on the task's project:
        the stored project on an update (a task cannot move), the body's ``project``
        on a create. Soft-deleted memberships, trashed projects and deactivated
        accounts are excluded, matching ``validate_lead``.

        Empty (so every pk is refused identically) when the project cannot be
        determined, and when the requester is not a member of it: ``POST /tasks/``
        validates the body before ``perform_create`` checks the requester's role,
        so without that an outsider could read a foreign project's membership off
        the difference between a 400 and a 403.

        The REST create/PATCH, bulk and sync upload paths all route through here.
        """
        users = get_user_model()._default_manager
        project_id: Any = getattr(self.instance, "project_id", None)
        if self.instance is None:
            raw = getattr(self, "initial_data", {}).get("project")
            try:
                project_id = Project._meta.pk.to_python(raw)
            except (DjangoValidationError, ValueError, TypeError, AttributeError):
                project_id = None
        if project_id is None:
            return users.none()
        request = self.context.get("request")
        if request is not None and getattr(request.user, "is_authenticated", False):
            from trueppm_api.apps.access.permissions import _membership_role

            if _membership_role(request, str(project_id)) is None:
                return users.none()
        return users.filter(
            is_active=True,
            pk__in=ProjectMembership.objects.filter(
                project_id=project_id,
                project__is_deleted=False,
                is_deleted=False,
            ).values("user_id"),
        )

    _AGENT_TASK_FIELDS = frozenset(
        {"executor_kind", "agent_state", "agent_refusal_reason", "on_behalf_of"}
    )

    def _validate_agent_task_fields(self, attrs: dict[str, Any]) -> None:
        """ADR-1485 child 14: who may write the agent-task fields, and what is coherent.

        The fields are an attribution claim ("an agent does this for person X"), so an
        unrestricted write would let a Member forge ``on_behalf_of`` onto anyone. Rules:

        - ``executor_kind`` is a planning decision: Project Manager (``Role.ADMIN``) or
          above only. Switching back to ``human`` clears the agent-only fields.
        - ``on_behalf_of`` must be an active project member (enforced by the field's
          queryset, ``_TaskOnBehalfOfField``); below ``Role.ADMIN`` the only
          allowed changes are null -> self and self -> null (no takeover, no clearing
          someone else's attribution). An unchanged value is never re-checked.
        - ``agent_state`` / ``agent_refusal_reason`` need an agent task and keep the
          refusal reason valid only while ``agent_state == "refused"`` (also a DB check).

        Enforced here, not in the view, because the sync upload reuses this serializer.
        Without a request (internal callers) the role gate is skipped.

        Audit reality: no agent token can write ``agent_state`` yet. ``mcp:read`` tokens are
        refused on writes to ``/api/v1/tasks/`` (that refusal lands in ``AgentAction``); the
        bulk-edit and sync-upload views are not MCP-wrapped, so authentication rejects the
        token with a 401 and writes no row. Successful ``api:full`` writes are not
        agent-attributed and are not recorded there.
        """
        from rest_framework.exceptions import PermissionDenied

        touched = self._AGENT_TASK_FIELDS & set(attrs)
        if not touched:
            return
        inst = self.instance
        project = attrs.get("project") or (inst.project if inst is not None else None)

        def effective(name: str, default: Any) -> Any:
            if name in attrs:
                return attrs[name]
            return getattr(inst, name) if inst is not None else default

        kind = effective("executor_kind", ExecutorKind.HUMAN)
        request = self.context.get("request")
        role: int | None = None
        if request is not None and project is not None:
            from trueppm_api.apps.access.permissions import _membership_role

            role = _membership_role(request, str(project.pk))
        is_admin = request is None or (role is not None and role >= Role.ADMIN)

        if "executor_kind" in attrs and attrs["executor_kind"] != (
            inst.executor_kind if inst is not None else ExecutorKind.HUMAN
        ):
            if not is_admin:
                raise PermissionDenied("Only a project Admin may change a task's executor kind.")
            if attrs["executor_kind"] == ExecutorKind.HUMAN:
                # Cleared rather than rejected: the fields only mean something for agents.
                attrs["agent_state"] = ""
                attrs["agent_refusal_reason"] = ""
                attrs["on_behalf_of"] = None
                return

        if kind != ExecutorKind.AGENT:
            if (
                attrs.get("agent_state")
                or attrs.get("agent_refusal_reason")
                or attrs.get("on_behalf_of")
            ):
                raise serializers.ValidationError(
                    "agent_state, agent_refusal_reason and on_behalf_of require "
                    "executor_kind 'agent'."
                )
            return

        state = effective("agent_state", "")
        if (
            "agent_state" in attrs
            and state != AgentTaskState.REFUSED
            and ("agent_refusal_reason" not in attrs)
        ):
            attrs["agent_refusal_reason"] = ""
        reason = effective("agent_refusal_reason", "")
        if reason and state != AgentTaskState.REFUSED:
            raise serializers.ValidationError(
                {
                    "agent_refusal_reason": (
                        "A refusal reason is only valid when agent_state is refused."
                    )
                }
            )

        self._validate_on_behalf_of_change(attrs, request, is_admin)

    def _validate_on_behalf_of_change(
        self, attrs: dict[str, Any], request: Any, is_admin: bool
    ) -> None:
        """Role-gate a CHANGE to ``on_behalf_of``; an unchanged value is never re-checked.

        Membership of the target is not checked here: the field only resolves members,
        so a non-member and an unused pk are refused before this runs (#5003).
        """
        from rest_framework.exceptions import PermissionDenied

        inst = self.instance
        # An unchanged value is a no-op: a sync upload or full-row PUT echoes the whole
        # row back, and re-checking it would 403 a Member's whole all-or-nothing batch
        # (or reject a since-deactivated principal) on every retry.
        target = attrs.get("on_behalf_of")
        current_id = inst.on_behalf_of_id if inst is not None else None
        target_id = target.pk if target is not None else None
        changed = "on_behalf_of" in attrs and target_id != current_id
        if changed and request is not None and not is_admin:
            # ADR-0112 §149: on_behalf_of is the delegating human approvals key off,
            # so below Admin the only moves are null -> self and self -> null.
            me = request.user.pk
            if not (
                (current_id is None and target_id == me) or (target_id is None and current_id == me)
            ):
                raise PermissionDenied(
                    "Below Admin you may only attribute agent work to yourself, or "
                    "clear your own attribution."
                )

    def _reject_pending_sprint_relink(self, attrs: dict[str, Any]) -> None:
        """ADR-0102 §3: a task pending sprint-acceptance is team-owned.

        Its sprint link may only change by ACCEPTING (keeps the sprint, clears
        pending) or REJECTING (removes it) via the dedicated scope-change endpoints
        — never through a generic task update. Blocking it here closes the bypass
        where any writer of the ``sprint`` field (REST PATCH by a member-assignee,
        or the mobile sync upload — both route through this serializer) could
        un-gate a pending injection, and it prevents the audit row / sprint_pending
        flag from being stranded by a write that skips ``reject_scope_change``.
        """
        sprint = attrs.get("sprint")
        if (
            self.instance is not None
            and getattr(self.instance, "sprint_pending", False)
            and "sprint" in attrs
            and str(getattr(sprint, "pk", None)) != str(self.instance.sprint_id)
        ):
            raise serializers.ValidationError(
                {
                    "sprint": (
                        "This task is pending sprint acceptance — accept or reject it "
                        "via the scope-change endpoints rather than changing its sprint "
                        "directly."
                    )
                }
            )

    def _reject_status_change_on_closed_sprint(self, attrs: dict[str, Any]) -> None:
        """#2680: a COMPLETED sprint freezes every task in it, board-wide.

        The web board computes ``boardReadOnly = sprintClosed || !canEditTask(role)``
        (``useBoardIdentity.ts``) — the ``sprintClosed`` term disables drag-to-promote
        for *every* role, including Admin, once the viewed sprint has closed, because
        ``completed_*`` and velocity are frozen at close (``SprintState.COMPLETED``)
        and a later status move would silently corrupt those already-reported
        numbers. That freeze lived in the client only: nothing here re-checked
        ``sprint.state`` on a task PATCH, so a direct ``PATCH /tasks/{id}/`` — or any
        client that skips the disabled drag handle — could still move a task inside
        a closed sprint even though the UI treats the board as read-only. Reject any
        ``status`` change on a task whose *current* sprint is COMPLETED, regardless
        of the caller's role, so the server enforces the same blanket freeze the
        client only used to imply.

        Deliberately narrower than ``can_user_edit_task``: this only ever removes a
        capability (it can reject a write ``can_user_edit_task`` would otherwise
        permit), it never grants one, so it is safe to run unconditionally rather
        than being folded into that predicate.
        """
        if self.instance is None or "status" not in attrs:
            return
        if attrs["status"] == self.instance.status:
            return
        sprint = self.instance.sprint
        if sprint is not None and sprint.state == SprintState.COMPLETED:
            raise serializers.ValidationError(
                {
                    "status": (
                        "This task belongs to a closed sprint and can no longer change status."
                    )
                }
            )

    def _reject_dating_sprint_committed_task(self, attrs: dict[str, Any]) -> None:
        """#2984: an undated BACKLOG task in a PLANNED or ACTIVE sprint cannot be dated.

        Sprint sovereignty: the team commits sprint work at Sprint Planning, and the
        sprint window is its schedule. A PM-set ``planned_start`` on such a task is
        indistinguishable afterwards from a team commitment — there is no provenance
        marker — so velocity and confidence signals would read the two identically.
        The Unscheduled gutter renders these rows read-only, but that was the only
        enforcement: ``PATCH /tasks/{id}/`` and the bulk endpoint (reachable from the
        ``⌘⇧K`` sheet) wrote the date for any Admin+.

        Scoped deliberately narrow, per the maintainer's decision on the issue:

        - BACKLOG status only — exactly the rows the gutter renders read-only
          (``useUnscheduledTasks``). A NOT_STARTED / IN_PROGRESS / REVIEW sprint task is
          committed work: it is undated by design (the ADR-0168 sprint floor schedules
          it), and the Gantt drag/resize (ADR-0067) and ADR-0603 "Commit start" must
          be able to write its first ``planned_start``. Refusing those broke both.
        - Only the null → date transition is refused. Rescheduling a sprint task that
          already carries a ``planned_start`` stays allowed, so ADR-0067's
          pull-to-commit Gantt drag keeps working.
        - ``planned_finish`` (write-only; resolved into ``duration``) counts as dating
          too, so a resize cannot be used as a side door.
        - PLANNED and ACTIVE only — the two states the gutter presents as read-only.
          COMPLETED keeps its own freeze (``_reject_status_change_on_closed_sprint``);
          a backlog row with no sprint is unguarded.
        - No role override. Like the closed-sprint guard this only ever removes a
          capability, so it runs unconditionally rather than inside
          ``can_user_edit_task``.

        Accepted residuals — this guard closes the direct side door, it does not make
        a BACKLOG sprint row undatable by any sequence of writes:

        - The guard keys on the task's *current* sprint. A write that pulls an undated
          row with no sprint *into* a live sprint and dates it in one PATCH is allowed:
          it is the Board's shipped "Add to a sprint" promote (``ScheduleTaskDialog``),
          whose ACTIVE-sprint case is already gated as pending scope by ADR-0102.
        - A write that also takes the task out of live sprints (``sprint: null``, or a
          move to a non-live sprint) is allowed — that is the documented remedy — and
          so is removing it first, then re-assigning it with a date in a second write.
        - Status is read *after* the write, like the sprint: moving the row out of
          BACKLOG (committing it) and dating it in one write is allowed, as the same
          two steps in two writes would be. This is deliberate: the Board's shipped
          ``ScheduleTaskDialog`` (BacklogBand ··· menu) sends
          ``PATCH {planned_start, status: NOT_STARTED, sprint: <current sprint>}``,
          and reading the status before the write would break it. An Admin can do the
          same through a raw PATCH. Flagged to the maintainer as an accepted residual.
        - Creates are never guarded (``self.instance is None``): ``POST /tasks/``, a
          bulk ``create`` with a new id, and a sync create carrying a live sprint,
          BACKLOG status and ``planned_start`` all succeed. Only updates (PATCH, bulk
          update and create-as-edit, sync update) are refused.
        - A BACKLOG task in a COMPLETED or CANCELLED sprint is not covered here (see
          ``_SPRINT_STATES_LOCKING_DATES``); whether it can be dated is decided by the
          #2680 freeze alone. The web gates on ``dates_locked_by_sprint`` and keeps a
          closed sprint's rows read-only on its own closed-sprint rule (#4938).
        """
        if self.instance is None or self.instance.planned_start is not None:
            return
        if attrs.get("planned_start") is None and attrs.get("planned_finish") is None:
            return
        current = self.instance.sprint
        if current is None or current.state not in _SPRINT_STATES_LOCKING_DATES:
            return
        if attrs.get("status", self.instance.status) != TaskStatus.BACKLOG:
            return
        after = attrs.get("sprint", current)
        if after is not None and after.state in _SPRINT_STATES_LOCKING_DATES:
            raise SprintCommittedDatesLockedError()

    def validate_status(self, value: str) -> str:
        """Refuse the legacy ``ON_HOLD`` status on a write (ADR-0039, #1781).

        ON_HOLD is kept in ``TaskStatus`` only so rows written before the five-column
        board still load. Nothing treats it consistently: the board folds it into
        Backlog, while ``CommittedTaskManager`` and the CPM feed still schedule it.
        Accepting new writes kept minting rows in that state, so they are refused
        with a stable code. Re-sending the value a legacy row already holds (a full
        PUT, a sync update echoing the row) is not a change and still succeeds, so a
        client can edit another field of such a row without first moving it.
        """
        if value == TaskStatus.ON_HOLD and getattr(self.instance, "status", None) != value:
            raise serializers.ValidationError(
                "ON_HOLD is a legacy status and can no longer be set. Use BACKLOG to park "
                "a task, or flag it blocked to record why it is stuck.",
                code="legacy_status",
            )
        return value

    def _evaluate_sprint_guardrails(self, attrs: dict[str, Any]) -> None:
        """Sprint/Phase/WBS guardrails (ADR-0101), evaluated on sprint assignment.

        Only evaluated when a task is being *assigned* to a sprint (sprint set to a
        non-null value). Tripped rules at WARN are advisory — they ride out as
        ``warnings`` on the response and never reject; only a rule the project Owner
        escalated to BLOCK raises (inside ``_evaluate_task_guardrails``).

        A create carrying a sprint is an assignment too (#1781): without this branch
        an Owner-escalated BLOCK could be skipped by creating the task straight into
        the sprint, over REST or through a sync-upload create, both of which run this
        serializer.
        """
        sprint = attrs.get("sprint")
        if "sprint" not in attrs or sprint is None:
            self._tripped_guardrails = []
        elif self.instance is not None:
            self._tripped_guardrails = self._evaluate_task_guardrails(self.instance, sprint)
        else:
            self._tripped_guardrails = self._evaluate_create_guardrails(attrs, sprint)

    def _evaluate_create_guardrails(self, attrs: dict[str, Any], sprint: Any) -> list[str]:
        """The ADR-0101 rules a not-yet-saved task can trip when created into ``sprint``.

        Only what the row's own body decides is evaluated; nothing is guessed:

        - ``summary_in_sprint`` / ``phase_in_sprint`` cannot trip. A new row has no
          WBS descendants, and its ``wbs_path`` is assigned after validation
          (ADR-0743), so there is nothing to probe. The update path's L1-root
          heuristic is deliberately not reproduced: a brand-new leaf is not a phase
          in the ADR-0293 sense (a phase has a structural child).
        - ``recurring_in_sprint`` reads ``is_recurring`` from the validated attrs.
          This serializer does not accept that field on a write (it is reported in
          ``dropped_fields``), so over REST it never trips here; the check is kept
          for a caller whose attrs carry it.
        - ``task_outside_sprint_window`` fires only when ``planned_start`` falls after
          the sprint's finish. The update path compares the CPM ``early_finish``,
          which a new row does not have yet; but CPM never schedules a task before
          its ``planned_start``, so a start after the sprint ends puts the whole task
          outside it. The other half (finishing before the sprint starts) needs the
          computed finish and is left to the next assignment write.
        """
        project = attrs.get("project") or getattr(sprint, "project", None)
        tripped = evaluate_sprint_guardrails(
            has_children=False,
            is_phase=False,
            is_recurring=bool(attrs.get("is_recurring", False)),
            task_start=None,
            task_finish=None,
            sprint_start=getattr(sprint, "start_date", None),
            sprint_finish=getattr(sprint, "finish_date", None),
        )
        planned_start = attrs.get("planned_start")
        sprint_finish = getattr(sprint, "finish_date", None)
        starts_after_sprint = (
            planned_start is not None
            and sprint_finish is not None
            and planned_start > sprint_finish
        )
        if starts_after_sprint and "task_outside_sprint_window" not in tripped:
            tripped.append("task_outside_sprint_window")
        if not tripped or project is None:
            return tripped
        self._raise_if_guardrail_blocked(project.pk, tripped)
        return tripped

    def _raise_if_guardrail_blocked(self, project_id: Any, tripped: list[str]) -> None:
        """Raise :class:`GuardrailBlockedError` for the first rule escalated to BLOCK."""
        from trueppm_api.apps.projects.models import (
            COMPOSITION_GUARDRAIL_RULES,
            GuardrailLevel,
            ProjectGuardrailPolicy,
        )

        policy = ProjectGuardrailPolicy.objects.filter(project_id=project_id).first()
        if policy is None:
            return
        for rule in tripped:
            if (
                rule in COMPOSITION_GUARDRAIL_RULES
                and policy.effective_level(rule) == GuardrailLevel.BLOCK
            ):
                raise GuardrailBlockedError(
                    rule=rule,
                    detail=GUARDRAIL_WARNING_COPY.get(rule, "This assignment is blocked."),
                    suggested_action=GUARDRAIL_SUGGESTED_ACTION.get(rule, "remove_from_sprint"),
                )

    def _merged_value(self, attrs: dict[str, Any], field: str) -> Any:
        """Effective value of ``field`` after applying a partial update.

        Returns the incoming value when ``field`` is present in ``attrs`` (even if
        that value is ``None``), otherwise the current instance's value (or ``None``
        on create). Mirrors ``dict.get(field, instance_value)`` presence semantics.
        """
        if field in attrs:
            return attrs[field]
        return getattr(self.instance, field) if self.instance is not None else None

    def _project_is_agile(self, project: Project | None) -> bool:
        """Same predicate as ``ProjectSerializer.get_agile_features``: any effective
        methodology except pure WATERFALL. Only evaluated on the refusal path."""
        if project is None:
            return False
        from .methodology import resolve_effective_methodology
        from .models import Methodology

        return resolve_effective_methodology(project) != Methodology.WATERFALL

    def _enforce_progress_anchor(self, attrs: dict[str, Any]) -> None:
        """Progress-anchor gate (ADR-0057 Q5): percent_complete > 0 needs an anchor.

        Block ``percent_complete > 0`` when the task has no planned_start and no
        sprint. For partial updates, merge instance state with the incoming attrs to
        determine the resulting effective values. ADMIN+ users are exempt so project
        managers can correct imported or manually-entered data.
        """
        new_pc = attrs.get("percent_complete")
        # Exact negation of the original `new_pc is not None and new_pc > 0`
        # guard — `not (new_pc > 0)` (rather than `new_pc <= 0`) so a NaN
        # percent still skips the gate exactly as before.
        if new_pc is None or not (new_pc > 0):
            return
        if self._merged_value(attrs, "planned_start") is not None:
            return
        if self._merged_value(attrs, "sprint") is not None:
            return
        project = self.instance.project if self.instance is not None else attrs.get("project")
        role = self._get_caller_role(project)
        if role is None or role < Role.ADMIN:
            raise ProgressAnchorError(agile=self._project_is_agile(project))

    def _enforce_milestone_rollup_lock(self, attrs: dict[str, Any]) -> None:
        """Milestone-rollup lock (ADR-0074): a targeted milestone's percent is computed.

        A milestone task with live targeting sprints has its percent_complete
        computed from sprint state — manual writes would silently revert on the next
        rollup recompute, so reject them at validate time with a structured error
        code the frontend can map to its lock affordance. Carries no role exemption:
        even admins close or unlink the sprint to override (audit-by-design).
        """
        if "percent_complete" in attrs and self.instance is not None and self.instance.is_milestone:
            from trueppm_api.apps.projects.models import Sprint

            has_live_targeting_sprint = Sprint.objects.filter(
                target_milestone_id=self.instance.pk, is_deleted=False
            ).exists()
            if has_live_targeting_sprint:
                raise MilestoneRollupLockedError()

    def _enforce_summary_percent_lock(self, attrs: dict[str, Any]) -> None:
        """Summary-task percent lock (ADR-0108 §4): a parent's percent is rolled up.

        A task with WBS children has its percent_complete rolled up
        (delivery-mode-aware) from its leaf descendants and computed on read — a
        manual write would be silently discarded on the next serialize, so reject
        it. Mirrors the milestone lock; leaf tasks stay writable. The has-children
        probe reuses the ``is_summary`` ltree shape.

        Subtask children count as children here on purpose: the documented contract
        is that a parent's percent complete is the weighted average of its subtasks'
        progress (``packages/website/src/content/docs/features/subtasks.md:41``), so a
        parent with subtasks is a rollup parent and its manual percent is locked
        (#1781 item 6, kept as documented).
        """
        if (
            "percent_complete" in attrs
            and self.instance is not None
            and self.instance.wbs_path is not None
        ):
            from django.db.models import BooleanField
            from django.db.models.expressions import RawSQL

            from trueppm_api.apps.projects.models import Task as _Task

            has_wbs_children = (
                _Task.objects.filter(project_id=self.instance.project_id, is_deleted=False)
                .annotate(
                    # Parameterized ltree query (%s placeholder) — no string
                    # interpolation of user input; the ltree operator can't be
                    # expressed in the ORM.
                    # nosemgrep: avoid-raw-sql
                    _is_descendant=RawSQL(
                        "wbs_path ~ (%s || '.*{1,}')::lquery",
                        [str(self.instance.wbs_path)],
                        output_field=BooleanField(),
                    )
                )
                .filter(_is_descendant=True)
                .exists()
            )
            if has_wbs_children:
                raise serializers.ValidationError(
                    {
                        "percent_complete": serializers.ErrorDetail(
                            "Summary task percent_complete is computed from its children "
                            "and cannot be set directly.",
                            code="summary_rollup_locked",
                        )
                    }
                )

    def _enforce_phase_rollup_locks(self, attrs: dict[str, Any]) -> None:
        """Phase locks (ADR-0293): status is computed; no three-point estimate or assignee.

        A *phase* — a non-subtask task with at least one structural (non-subtask)
        child — is a pure rollup. Its status is materialized from its leaves
        (``rollup_phase_statuses_detailed``) and can never be set directly.

        The three-point estimate and the assignee have **no** rollup (#5211):
        neither has a sound aggregate. So setting one is refused, but *clearing* it is
        allowed — a row keeps whatever it carried before it gained its first child,
        and a lock on the clear would strand that value for good (a stranded assignee
        still counts as capacity load, ADR-1552).

        Enforcement lives entirely in this serializer (ADR-0112
        API-first single source of truth) so an MCP/agent caller is blocked
        identically to the UI. Each lock fires only when the request actually
        *changes* the locked attribute (a PATCH that omits it, or re-sends the same
        value, still succeeds). is_phase is probed once, lazily, only when a locked
        field is in the payload.
        """
        status_lock = "status" in attrs
        estimate_lock = bool(self._THREE_POINT_FIELDS & set(attrs))
        assignee_lock = "assignee" in attrs
        if (status_lock or estimate_lock or assignee_lock) and self._instance_is_phase():
            if status_lock and attrs["status"] != getattr(self.instance, "status", None):
                raise serializers.ValidationError(
                    {
                        "status": serializers.ErrorDetail(
                            "Phase status is rolled up from its children and cannot be "
                            "set directly.",
                            code="phase_status_rollup_locked",
                        )
                    }
                )
            if estimate_lock and any(
                attrs.get(field) is not None and attrs[field] != getattr(self.instance, field, None)
                for field in self._THREE_POINT_FIELDS
            ):
                raise serializers.ValidationError(
                    {
                        field: serializers.ErrorDetail(
                            "A phase has no three-point estimate of its own. Estimate the tasks "
                            "inside it; a value left on the phase can only be cleared.",
                            code="phase_estimate_rollup_locked",
                        )
                        for field in self._THREE_POINT_FIELDS
                        if field in attrs
                    }
                )
            if (
                assignee_lock
                and attrs["assignee"] is not None
                and attrs["assignee"].pk != getattr(self.instance, "assignee_id", None)
            ):
                raise serializers.ValidationError(
                    {
                        "assignee": serializers.ErrorDetail(
                            "A phase cannot be assigned. Assign the tasks inside it; an "
                            "assignee left on the phase can only be cleared.",
                            code="assignee_on_phase",
                        )
                    }
                )

    def _enforce_project_span(self, attrs: dict[str, Any]) -> None:
        """Cumulative project-span guard (#1862): reject writes that overflow the span.

        The model field caps a single task's duration, but the CPM engine also
        rejects a project whose task durations + dependency lags SUM past
        ``MAX_PROJECT_SPAN_DAYS``. Without a write-boundary check ~11 max-duration
        tasks persist fine and then every ``recalculate_schedule`` throws (run
        FAILED, Monte Carlo 400) until the data is hand-corrected. Fail early here so
        the error lands on the offending write. Enforced on create, and on any update
        that changes this task's duration (an unrelated PATCH must not be blocked by
        pre-existing data).

        (Project-start floor #867: a planned_start earlier than the project start is
        no longer rejected — ``shift_project_start_if_needed`` auto-shifts the project
        boundary at save time instead, which is a side effect and not a validate-time
        concern.)
        """
        project = self.instance.project if self.instance is not None else attrs.get("project")
        if project is not None and (self.instance is None or "duration" in attrs):
            from django.core.exceptions import ValidationError as DjangoValidationError

            effective_duration = attrs.get(
                "duration",
                self.instance.duration if self.instance is not None else 1,
            )
            try:
                validate_project_span(
                    project.pk,
                    exclude_task_pk=self.instance.pk if self.instance is not None else None,
                    added_task_duration_days=effective_duration,
                )
            except DjangoValidationError as exc:
                raise serializers.ValidationError({"duration": exc.messages}) from exc

    def _validate_three_point_order(self, attrs: dict[str, Any]) -> None:
        """Three-point estimate ordering (#1982, mirrors the engine invariant).

        The Monte Carlo sampler only draws when all three estimates are present, so a
        complete triple must satisfy optimistic <= most_likely <= pessimistic.
        Without this check the API accepts data the engine later rejects, and the
        invalid row detonates at compute time — a hard 500 on the compute-on-read
        program schedule (#1981), or a silently-FAILED single-project recompute that
        keeps serving stale dates. Validate against the merged instance+attrs state so
        a partial PATCH that crosses the invariant against stored values is still
        rejected; only run when the write actually touches an estimate field, so an
        unrelated PATCH on a task with pre-existing (legacy/imported) invalid
        estimates is not blocked — same policy as the project-span guard. A partial
        estimate (not all three present) stays unvalidated, matching the engine.
        """
        if self._THREE_POINT_FIELDS & set(attrs):
            _pert = {
                field: (attrs[field] if field in attrs else getattr(self.instance, field, None))
                for field in ("optimistic_duration", "most_likely_duration", "pessimistic_duration")
            }
            _opt = _pert["optimistic_duration"]
            _ml = _pert["most_likely_duration"]
            _pess = _pert["pessimistic_duration"]
            if not three_point_estimates_ordered(_opt, _ml, _pess):
                raise serializers.ValidationError(
                    {
                        "most_likely_duration": serializers.ErrorDetail(
                            "Three-point estimates must satisfy optimistic ≤ most "
                            f"likely ≤ pessimistic (got {_opt} ≤ {_ml} ≤ {_pess}).",
                            code="invalid_three_point_estimate",
                        )
                    }
                )

    #: Fields whose write arms :meth:`_validate_actual_dates` (ADR-1153).
    _ACTUAL_DATE_FIELDS: frozenset[str] = frozenset({"actual_start", "actual_finish"})

    def _validate_actual_dates(self, attrs: dict[str, Any]) -> None:
        """Actual-date invariants (ADR-1153, #3529) — ordering, future bound, sign-off gate.

        Runs **only when the write touches an actual field**, so an unrelated PATCH to a
        task carrying pre-existing invalid actuals (legacy rows, MS Project imports) is
        not blocked — the same policy as ``_validate_three_point_order`` and
        ``_enforce_project_span``.

        The three rules themselves live in ``projects.actual_date_rules`` (#3709), shared
        with every other write path that persists these fields (the MS Project importer,
        seed replay). This method owns only the field-touch and payload-vs-instance
        semantics that are specific to a partial ``PATCH`` — a full-row write has no such
        distinction to make, which is why the shared module's ``check_actual_dates``
        convenience wrapper is not used here:

        1. **Ordering.** ``actual_start > actual_finish`` is physically impossible input,
           not out-of-sequence truth. The engine already rejects it
           (``_validate_task_actual_order``) — but it does so at *compute* time, by
           raising ``InvalidScheduleInput``, which fails the whole project's recompute
           rather than the one bad row. Rejecting it at the write boundary is what keeps
           one PATCH from stranding a project on stale dates. Resolved
           payload-else-instance, so a partial PATCH that crosses the invariant against a
           *stored* value is still rejected.
        2. **Future bound.** Neither field may exceed
           ``max(data date, today)``. The data date is ``Project.status_date`` resolved
           through the single existing helper. ``max`` and not the data date alone
           because ``status_date`` is routinely **stale** — a project last statused in
           January still carries January, and bounding at it would reject a PM recording
           a finish of *today*, the most common legitimate entry. A deliberately
           *forward*-dated data date still widens the bound, which is the case where
           honoring it is meaningful. Checked only against a field this write actually
           sets (raw payload, no instance fallback) — an unrelated PATCH must not be
           blocked by a pre-existing out-of-bound value.
        3. **Sign-off gate.** ``actual_finish`` may only be set when the task's effective
           status is REVIEW or COMPLETE. ``engine._is_complete`` reads completion as
           ``actual_finish is not None or percent_complete >= 100``, so a finish written
           onto an in-flight task pins it as complete in CPM while the board still shows
           it in progress — a contradictory state reachable in a single agent or
           integration write. This is not new intent:
           ``_apply_transition_actuals`` already clears ``actual_finish`` on a reopen out
           of COMPLETE, and ``Task._coerce_signoff_percent`` already treats these two
           statuses as the ones meaning "delivered". Because the status is resolved
           payload-else-instance, ``{status: COMPLETE, actual_finish: ...}`` is accepted
           as one write — only a *bare* finish on an in-flight task is refused. Checked
           only when this write actually sets ``actual_finish`` (raw payload) — the same
           "don't re-validate an untouched field" policy as the future bound above.

        A half-populated row — an ``actual_finish`` with no ``actual_start`` — stays
        **valid by design** (ADR-0136): a task completed without ever being IN_PROGRESS
        never recorded a start, and the progress-aware CPM pass derives its span backward
        from the finish. Neither field is ever required.

        The server-written auto-stamps in :meth:`_apply_transition_actuals` are out of
        reach by construction: ``validate()`` runs before ``update()``, and those helpers
        write into ``validated_data`` afterwards, so a server ``today`` is never
        re-validated against a stale data date.
        """
        if not (self._ACTUAL_DATE_FIELDS & set(attrs)):
            return

        instance = self.instance
        start = attrs.get("actual_start", getattr(instance, "actual_start", None))
        finish = attrs.get("actual_finish", getattr(instance, "actual_finish", None))

        violation = check_actual_date_order(start, finish)
        if violation is not None:
            self._raise_actual_date_violation(violation)

        project = attrs.get("project") or getattr(instance, "project", None)
        if project is not None:
            for field, label in (
                ("actual_start", "Actual start"),
                ("actual_finish", "Actual finish"),
            ):
                violation = check_actual_date_bound(field, label, attrs.get(field), project)
                if violation is not None:
                    self._raise_actual_date_violation(violation)

        if attrs.get("actual_finish") is not None:
            effective_status = attrs.get("status", getattr(instance, "status", None))
            violation = check_actual_finish_signoff(attrs.get("actual_finish"), effective_status)
            if violation is not None:
                self._raise_actual_date_violation(violation)

    @staticmethod
    def _raise_actual_date_violation(violation: ActualDateViolation) -> None:
        """Raise the field-level DRF error for one ADR-1153 rule violation (#3709)."""
        raise serializers.ValidationError(
            {violation.field: serializers.ErrorDetail(violation.message, code=violation.code)}
        )

    def _validate_product_backlog(self, attrs: dict[str, Any]) -> None:
        """Validate ADR-0105 fields: parent-epic membership and the DoR-gated READY move.

        - ``parent_epic`` must be a ``type=EPIC`` task in the same project, not the task
          itself, and not itself nested under another epic (epics don't nest in 0.3).
        - Transitioning ``dor`` to READY is gated (advisory): the story must be estimated
          with at least one acceptance criterion and all criteria met (#731). The gate
          blocks the PO's *Ready* action only — it does not block sprint intake.

        Structural backlog fields (work-item type→EPIC, parent_epic links, and the
        per-model scoring inputs) are PO-owned per ADR-0105 §6 and gated to
        Admin+ OR the Product-Owner facet (ADR-0078/#927/#1095) via
        ``can_manage_backlog`` + ``has_team_facet``. Story-grooming fields the team
        shares (``dor``, ``sprint_rank``, ``story_points``) and quick-add (``type``
        among story/task/bug/spike) stay at the normal task-write permission.
        Acceptance criteria are written through the AcceptanceCriterion endpoints.
        """
        self._enforce_backlog_structural_gate(attrs)
        self._validate_parent_epic(attrs)
        self._validate_dor_ready_transition(attrs)

    # Scoring inputs whose write triggers the ADR-0105 §6 structural-field gate.
    _BACKLOG_SCORING_FIELDS = frozenset(
        {
            "business_value",
            "time_criticality",
            "risk_reduction",
            "job_size",
            "reach",
            "impact",
            "confidence",
            "effort",
            "value",
            "effort_estimate",
        }
    )

    def _enforce_backlog_structural_gate(self, attrs: dict[str, Any]) -> None:
        """Gate structural backlog writes to Admin+ or the Product-Owner facet (ADR-0105 §6).

        Only enforced when a structural field (``parent_epic``, epic type
        (de)classification, or a prioritization scoring input) is actually being
        written, so it never interferes with quick-add (type=STORY) or ordinary
        story grooming.

        Both arms refuse a revoked project member (#3386), and each needed its own
        fix. The facet arm runs whenever the role arm refused, so it is load-bearing
        that ``has_team_facet`` floors on a live ``ProjectMembership``: the ADR-0078
        §F mirror is create-only, so revoking project access leaves the mirrored
        ``TeamMembership`` behind with its PO flag intact. The role arm needed
        ``_get_caller_role`` to filter ``is_deleted`` — otherwise a revoked *Admin*
        satisfied ``can_manage_backlog`` outright and the facet floor was never
        reached, leaving this gate open on the axis nobody was looking at.
        """
        from rest_framework.exceptions import PermissionDenied

        from trueppm_api.apps.access.permissions import _is_product_owner, can_manage_backlog
        from trueppm_api.apps.projects.models import TaskType

        existing_type = getattr(self.instance, "type", None)
        # Epic (de)classification: becoming an EPIC, or changing an existing EPIC away.
        type_is_structural = "type" in attrs and (
            attrs["type"] == TaskType.EPIC or existing_type == TaskType.EPIC
        )
        touches_structural = (
            "parent_epic" in attrs
            or type_is_structural
            or bool(self._BACKLOG_SCORING_FIELDS & set(attrs))
        )
        if not touches_structural:
            return
        project = self.instance.project if self.instance is not None else attrs.get("project")
        if project is None:
            return
        request = self.context.get("request")
        caller = getattr(request, "user", None) if request else None
        allowed = can_manage_backlog(self._get_caller_role(project)) or (
            caller is not None and request is not None and _is_product_owner(request, project.pk)
        )
        if not allowed:
            raise PermissionDenied(
                "Managing the product backlog (work-item type, epic links, and "
                "prioritization scoring) requires Project Manager role, the "
                "Product Owner facet, or above."
            )

    def _validate_parent_epic(self, attrs: dict[str, Any]) -> None:
        """Validate parent-epic membership (same project, is an epic, no self/nesting)."""
        from trueppm_api.apps.projects.models import TaskType

        parent_epic = attrs.get("parent_epic")
        if "parent_epic" not in attrs or parent_epic is None:
            return
        task_project_id = (
            self.instance.project_id
            if self.instance is not None
            else getattr(attrs.get("project"), "pk", None)
        )
        if parent_epic.type != TaskType.EPIC:
            raise serializers.ValidationError({"parent_epic": "Referenced task is not an epic."})
        if task_project_id is not None and str(parent_epic.project_id) != str(task_project_id):
            raise serializers.ValidationError(
                {"parent_epic": "Epic does not belong to this project."}
            )
        if self.instance is not None and parent_epic.pk == self.instance.pk:
            raise serializers.ValidationError({"parent_epic": "A task cannot be its own epic."})
        if parent_epic.parent_epic_id is not None:
            raise serializers.ValidationError(
                {"parent_epic": "Epics cannot be nested (the parent already has an epic)."}
            )

    def _validate_dor_ready_transition(self, attrs: dict[str, Any]) -> None:
        """Gate the DoR → READY transition (advisory; #731).

        Criteria live on the saved instance (the AcceptanceCriterion child rows);
        story_points may be changed in the same PATCH.
        """
        from trueppm_api.apps.projects.models import DorState

        if attrs.get("dor") != DorState.READY:
            return
        blockers: list[str] = []
        if self.instance is not None:
            eff_points = attrs.get("story_points", self.instance.story_points)
            criteria = list(self.instance.acceptance_criteria.all())
            met = sum(1 for c in criteria if c.met)
            if eff_points is None:
                blockers.append("unestimated")
            if not criteria:
                blockers.append("no_acceptance_criteria")
            elif met < len(criteria):
                blockers.append("acceptance_criteria_unmet")
        else:
            # A brand-new task has no criteria yet — it cannot start out Ready.
            blockers.append("no_acceptance_criteria")
        if blockers:
            raise serializers.ValidationError(
                {"dor": f"Cannot mark ready — unresolved: {', '.join(blockers)}."}
            )

    def _evaluate_task_guardrails(self, task: Task, sprint: Any) -> list[str]:
        """Evaluate ADR-0101 guardrails for assigning ``task`` to ``sprint``.

        Returns the list of tripped rule keys (for the WARN response payload). If
        any tripped rule is escalated to BLOCK by the project's effective policy,
        raises :class:`GuardrailBlockedError` for the first such rule instead.

        A **phase** (a non-subtask task with >= 1 structural non-subtask child) is a
        special case: assigning it to a sprint is an *unconditional* hard rejection
        (ADR-0293, superseding the ADR-0101 warn default) — a standard DRF
        ``serializers.ValidationError`` on ``sprint`` with the stable code
        ``phase_in_sprint_forbidden``, raised regardless of any
        ``ProjectGuardrailPolicy`` (not owner-escalatable, not relaxable).

        Summary detection uses a direct ltree child-existence query rather than the
        ``is_summary`` annotation, because ``validate`` may run on an instance loaded
        without that annotation (e.g. a bare PATCH). Recurring tasks are exempt from
        WBS/phase rules by construction (``wbs_path`` is null), but are still caught
        by ``recurring_in_sprint``.
        """

        wbs_path = task.wbs_path
        is_phase = bool(wbs_path) and re.fullmatch(r"\d+", str(wbs_path)) is not None
        has_children = False
        if wbs_path:
            # A task is a summary if any non-deleted task has a wbs_path one or more
            # levels deeper, i.e. starting with "<this path>.". Uses the ltree
            # ``descendant`` lookup (``<@``) so the GiST index on ``wbs_path`` applies.
            descendants = task_descendants(task)
            has_children = descendants.exists()
            # A *structural* child is a real WBS task, not a drawer-created subtask
            # (``is_subtask=True``). This is the reconciliation the epic (#1752) asks
            # for: `is_phase` above only recognises a WBS L1 root (``^\d+$``), but a
            # mid-tree summary that owns real (non-subtask) children is *also* a
            # phase-rollup. Committing either to a sprint double-counts velocity, so
            # the hard block below keys off ``is_phase_task`` (the broad
            # definition) rather than the narrow L1-root ``is_phase``. Sibling issue
            # #1753 adds a first-class ``is_phase`` annotation; until it lands on main
            # we compute the structural-child probe independently here. The
            # leaf-with-subtasks summary case (children are ``is_subtask=True``) is
            # deliberately excluded so it keeps its legitimate ``summary_in_sprint``
            # warn behaviour and is never hard-blocked.

        # Hard invariant (ADR-0293, supersedes the ADR-0101 warn default for phases):
        # committing a phase — a non-subtask task with >= 1 structural (non-subtask)
        # child — to a sprint is never legitimate, so it is an unconditional 400,
        # NOT owner-escalatable and NOT relaxable via ProjectGuardrailPolicy. Raised
        # as a standard DRF field error on ``sprint`` carrying the stable machine code
        # ``phase_in_sprint_forbidden`` (agent/MCP-safe API contract, ADR-0112). The
        # softer WARN/BLOCK guardrail path below still handles summary/window/recurring.
        if is_phase_task(task):
            raise serializers.ValidationError(
                {
                    "sprint": serializers.ErrorDetail(
                        GUARDRAIL_WARNING_COPY["phase_in_sprint"],
                        code="phase_in_sprint_forbidden",
                    )
                }
            )

        # Effective task window: planned_start (PM commitment) falling back to the
        # CPM early_start; finish via early_finish. A task with no dates can't be
        # "outside" a window, so the window rule simply won't fire.
        task_start = task.planned_start or task.early_start
        task_finish = task.early_finish

        tripped = evaluate_sprint_guardrails(
            has_children=has_children,
            is_phase=is_phase,
            is_recurring=task.is_recurring,
            task_start=task_start,
            task_finish=task_finish,
            sprint_start=getattr(sprint, "start_date", None),
            sprint_finish=getattr(sprint, "finish_date", None),
        )
        if not tripped:
            return []

        self._raise_if_guardrail_blocked(task.project_id, tripped)
        return tripped

    def _active_prioritization_model(self, obj: Task) -> str:
        """The project's active prioritization model, preferring a context-supplied value.

        The grooming-list view passes ``prioritization_model`` in context so the score for
        every row is computed without a per-row Project query.
        """
        if "prioritization_model" in self.context:
            return str(self.context["prioritization_model"])
        project = getattr(obj, "project", None)
        return getattr(project, "prioritization_model", "none") if project else "none"

    def get_prioritization_score(self, obj: Task) -> float | None:
        from trueppm_api.apps.projects.product_backlog_services import compute_score

        return compute_score(obj, self._active_prioritization_model(obj))

    def get_criteria_met_count(self, obj: Task) -> int:
        from trueppm_api.apps.projects.product_backlog_services import ac_counts

        return ac_counts(obj)[0]

    def get_criteria_total(self, obj: Task) -> int:
        from trueppm_api.apps.projects.product_backlog_services import ac_counts

        return ac_counts(obj)[1]

    def get_dor_blockers(self, obj: Task) -> list[str]:
        from trueppm_api.apps.projects.product_backlog_services import dor_blockers

        return dor_blockers(obj)

    def get_can_edit(self, obj: Task) -> bool:
        """Authoritative per-task edit verdict for the requesting user (ADR-0133).

        Delegates to the SAME predicate the IsProjectMemberWriteOrOwn permission
        class enforces, so the client's gate can never drift from the server's.
        """
        request = self.context.get("request")
        if request is None:
            return False
        from trueppm_api.apps.access.permissions import can_user_edit_task

        return can_user_edit_task(request, obj, method="PATCH")

    def get_dates_locked_by_sprint(self, obj: Task) -> bool:
        """Whether a write that dates this task would be refused (sprint sovereignty).

        ``True`` when the task has no ``planned_start``, is BACKLOG status, and belongs
        to a PLANNED or ACTIVE sprint: its timing comes from the sprint, so setting
        ``planned_start`` or ``planned_finish`` is refused with
        ``sprint_committed_dates_locked`` for every role. Committed (non-BACKLOG)
        sprint tasks and tasks that already have a date are not affected.
        """
        # Same predicate as ``_reject_dating_sprint_committed_task``. ``obj.sprint`` is
        # read only when ``sprint_id`` is set, and the task list querysets
        # ``select_related("sprint")``, so this adds no query per row.
        if (
            obj.planned_start is not None
            or obj.sprint_id is None
            or obj.status != TaskStatus.BACKLOG
        ):
            return False
        sprint = obj.sprint
        return sprint is not None and sprint.state in _SPRINT_STATES_LOCKING_DATES

    @extend_schema_field(
        serializers.DateField(allow_null=True, help_text=EFFECTIVE_START_FLOOR_HELP)
    )
    def get_effective_start_floor(self, obj: Task) -> str | None:
        """The engine's start floor (ADR-0168), from the function the engine input uses."""
        from trueppm_api.apps.scheduling.services import effective_start_floor

        floor = effective_start_floor(obj)
        return floor.isoformat() if floor is not None else None

    def get_can_delete(self, obj: Task) -> bool:
        """Authoritative per-task delete verdict (ADR-0133).

        Differs from ``can_edit`` only for a Product Owner: the PO facet grooms
        (edits) EPIC/STORY items but may not DELETE them.
        """
        request = self.context.get("request")
        if request is None:
            return False
        from trueppm_api.apps.access.permissions import can_user_edit_task

        return can_user_edit_task(request, obj, method="DELETE")

    def get_can_edit_estimates(self, obj: Task) -> bool:
        """Authoritative per-task estimate-write verdict (ADR-0743, #2596).

        Delegates to the SAME predicate ``_validate_estimate_write_permitted``
        enforces, so the client control in ``EstimatesTab`` gates off exactly the
        rule the server applies. Under ``PM_ONLY`` this is False for a Member who
        may otherwise edit the task, which is precisely the case a plain
        ``can_edit`` cannot express.
        """
        request = self.context.get("request")
        if request is None:
            return False
        from trueppm_api.apps.access.permissions import can_user_write_estimates

        return can_user_write_estimates(request, obj.project)

    def get_can_log_time(self, obj: Task) -> bool:
        """Authoritative per-task time-log verdict for the requesting user (ADR-0185 §3).

        Delegates to the SAME predicate the CanLogTime permission class enforces, so the
        client's "+ time" gate can never drift from the server's rule. Fails closed to
        ``False`` when serialized without a request (nested serialization, tests).
        """
        request = self.context.get("request")
        if request is None:
            return False
        from trueppm_api.apps.access.permissions import can_user_log_time

        return can_user_log_time(request, obj)

    @extend_schema_field(BlockingTaskDetailSerializer(allow_null=True))
    def get_blocking_task_detail(self, obj: Task) -> dict[str, Any] | None:
        """Lightweight read of the soft ``blocking_task`` link (ADR-0124, #1135).

        Returns ``{id, short_id, qualified_id, title}`` for the task this one is waiting on, or
        ``None`` when no soft link is set. Reads the ``select_related`` relation so
        a list response adds no per-row query. This is a *soft* link — it never
        feeds CPM (distinct from a ``Dependency`` edge).
        """
        bt = obj.blocking_task
        if bt is None:
            return None
        return {
            "id": str(bt.pk),
            "short_id": f"T-{bt.short_id}" if bt.short_id else "",
            # The link is validated to stay in-project, so ``obj.project`` (already
            # loaded) keys it without loading ``bt.project`` per row.
            "qualified_id": format_qualified_ref(
                obj.project.code if bt.project_id == obj.project_id else "",
                format_short_id_display(bt.short_id, "T"),
            ),
            "title": bt.name,
        }

    @extend_schema_field(BlockedByRefSerializer(allow_null=True))
    def get_blocked_by(self, obj: Task) -> dict[str, Any] | None:
        """Return the actor who flagged the task blocked as ``{id, username}`` (#1135).

        Team-visible (per the ADR-0121 actor-attribution precedent). ``None`` when
        the task is not flagged or the actor record was cleared.
        """
        if obj.blocked_by_id is None or obj.blocked_by is None:
            return None
        return {"id": str(obj.blocked_by_id), "username": obj.blocked_by.username}

    def get_blocked_age_seconds(self, obj: Task) -> int | None:
        """Whole seconds the task has been blocked, or ``None`` if not blocked (#1135)."""
        from trueppm_api.apps.projects.blocker_services import blocked_age_seconds

        return blocked_age_seconds(obj.blocked_since)

    def get_is_impediment(self, obj: Task) -> bool:
        """True when the task is flagged blocked AND a structured type is recorded.

        The "impediment vs paused" split (#1125): an impediment carries a
        ``blocker_type`` the SM/PM can triage; a bare flag with no type is a plain
        "paused" signal.
        """
        return bool((obj.blocked_reason or "").strip()) and bool(obj.blocker_type)

    @extend_schema_field(
        serializers.IntegerField(
            allow_null=True,
            help_text=(
                "How late the task actually finished against the active baseline: "
                "actual_finish minus the baseline finish, measured in working time and "
                "reported in calendar days. Positive = late. A milestone baselined at the "
                "start of a Monday and finished on the Friday before reads 0, not -3. "
                "Null without an actual finish or a baseline finish."
            ),
        )
    )
    def get_schedule_variance_days(self, obj: Task) -> int | None:
        """How late finished work landed against the active baseline (#4203).

        Uses the active-baseline snapshot date, not early_finish (CPM). early_finish
        drifts toward actual_finish on each CPM recompute, making the variance appear
        to shrink even when work is running late. Without an active baseline the
        metric is undefined — returns None rather than a misleading CPM-relative value.

        An actual finish is a recorded day and is read as its end, except a milestone
        with no work predecessor, which is read at the start of its day to match how
        its baseline was captured (#4460). The baseline
        finish carries the edge of the day it was captured at
        (``BaselineTask.finish_at_day_start``), so a start-of-day milestone is read
        as the end of the working day before it — the same comparison
        ``program_rollup._schedule_variance_by_project`` averages, so the per-task
        and program-level numbers agree.
        """
        actual = obj.actual_finish
        baseline: date | None = getattr(obj, "baseline_finish", None)
        if not (actual and baseline):
            return None
        from trueppm_api.apps.scheduling.finish_reading import (
            actual_finish_reading,
            milestones_without_work_predecessor,
        )

        # ``has_work_predecessor`` is annotated on the list queryset (no per-row query);
        # a non-annotated instance falls back to one indexed lookup.
        if not obj.is_milestone:
            no_work_pred = False
        else:
            annotated = getattr(obj, "has_work_predecessor", None)
            no_work_pred = (
                not annotated
                if annotated is not None
                else bool(milestones_without_work_predecessor([obj.pk]))
            )
        return self._finish_vs_baseline_days(
            obj,
            (baseline, getattr(obj, "baseline_finish_at_day_start", None)),
            actual_finish_reading(
                actual, is_milestone=obj.is_milestone, has_work_predecessor=not no_work_pred
            ),
        )

    @extend_schema_field(
        serializers.IntegerField(
            allow_null=True,
            help_text=(
                METRIC_DEFINITIONS["baseline_finish_variance_days"] + " "
                "Current forecast finish (early_finish) against the active baseline "
                "finish, measured in working time and reported in calendar days. "
                "Positive = the forecast is later than the baseline. A start-of-day "
                "milestone whose shown finish hops a weekend without moving in working "
                "time reads 0. Null when the task has no forecast finish or no "
                "baseline finish."
            ),
        )
    )
    def get_baseline_finish_variance_days(self, obj: Task) -> int | None:
        """Forecast finish vs the baseline finish, in working time (#4203).

        The board card's and schedule drawer's baseline chip. It used to be the
        client's shown-day subtraction of ``baseline_finish`` from the forecast,
        which cannot be made right on the client: the edge of each day lives on
        the server (the task's own milestone reading, and the baseline's stored
        ``finish_at_day_start``).
        """
        from trueppm_api.apps.scheduling.finish_reading import task_finish_at_day_start

        baseline: date | None = getattr(obj, "baseline_finish", None)
        if baseline is None or obj.early_finish is None:
            return None
        base_at_start: bool | None = getattr(obj, "baseline_finish_at_day_start", None)
        at_start = task_finish_at_day_start(obj)
        if getattr(obj, "is_summary", False) and not obj.is_milestone:
            live, baselined = self._summaries_at_day_start(obj)
            at_start = obj.pk in live
            # Set only on a hit: a stored ``None`` means the edge is unknown.
            if obj.pk in baselined:
                base_at_start = True
        return self._finish_vs_baseline_days(
            obj, (baseline, base_at_start), (obj.early_finish, at_start)
        )

    def _summaries_at_day_start(self, obj: Task) -> tuple[set[Any], set[Any]]:
        """The project's phases finishing at the start of their day, live and baselined.

        A phase's edge is its leaves' (#5442), which its own row does not carry. Read
        per project and baseline and memoized on the root serializer's context, like
        the calendar below: a list costs a fixed set of queries, and none when no
        phase on it has a baseline finish.
        """
        from trueppm_api.apps.scheduling.finish_reading import (
            baseline_summaries_at_day_start,
            live_summaries_at_day_start,
        )

        context = cast("dict[str, Any]", self.context)
        cache: dict[Any, tuple[set[Any], set[Any]]] = context.setdefault(
            "_summaries_at_day_start", {}
        )
        baseline_id = getattr(obj, "baseline_annotated_id", None)
        key = (obj.project_id, baseline_id)
        if key not in cache:
            cache[key] = (
                live_summaries_at_day_start(obj.project_id),
                baseline_summaries_at_day_start(baseline_id) if baseline_id else set(),
            )
        return cache[key]

    def _finish_vs_baseline_days(
        self,
        obj: Task,
        base: tuple[date, bool | None],
        cur: tuple[date, bool | None],
    ) -> int:
        """``finish_shift_days(base, cur)`` with a per-request project calendar.

        The calendar is composed only when either side is a start-of-day reading —
        an end-of-day pair diffs identically without one — and at most once per
        project per serialization: it is memoized on the root serializer's context,
        which every row of a list response shares. A task list with no start-of-day
        baseline or milestone therefore issues no extra query, and one that has
        them issues a fixed set per project, never one per row.
        """
        from trueppm_api.apps.scheduling.finish_reading import finish_shift_days

        if base == cur or not (base[1] or cur[1]):
            return finish_shift_days(base, cur, None)
        return finish_shift_days(base, cur, self._project_sched_calendar(obj))

    def _project_sched_calendar(self, obj: Task) -> Any:
        """The task's composed project calendar, memoized per serialization."""
        from trueppm_api.apps.scheduling.calendars import project_sched_calendars

        # DRF types ``context`` as a Mapping; it is the root serializer's own dict,
        # which is what makes the memo shared by every row of a list response.
        context = cast("dict[str, Any]", self.context)
        cache: dict[str, Any] = context.setdefault("_sched_calendars", {})
        key = str(obj.project_id)
        if key not in cache:
            cache[key] = project_sched_calendars([obj.project_id]).get(key)
        return cache[key]

    def get_scheduled_finish(self, obj: Task) -> str | None:
        """Mirror of ``early_finish`` under the ADR-0752 ``scheduled_*`` name.

        Not a stored column: remaining work always ends when the task ends, so
        ``scheduled_finish`` is always identical to ``early_finish``. Exposed
        under its own name so a consumer never has to mix the
        ``scheduled_*``/``early_*`` vocabularies in one expression (ADR-0752 §2).
        """
        return obj.early_finish.isoformat() if obj.early_finish else None

    def get_remaining_duration(self, obj: Task) -> int:
        """Working days of REMAINING work (ADR-0752 §2).

        The installed scheduler's own remaining-work rule,
        ``_effective_duration_days``, called on an engine ``Task`` built from
        this row: ``duration`` less the days ``percent_complete`` has used,
        clamped at zero. It is called, not restated, so this value is always the
        window the installed engine scheduled ``early_start``/``early_finish``
        over (#5034). That function exists in every supported scheduler
        release, unlike the helpers it is built from, so an install that
        resolves the published package imports it too. Serializer-computed, not
        persisted: unlike ``scheduled_start`` (which utilization, #2623, needs
        to filter on in the database), nothing queries this value, so no column
        is needed for it.
        """
        from trueppm_scheduler import Task as EngineTask
        from trueppm_scheduler.engine import _effective_duration_days

        return _effective_duration_days(
            EngineTask(
                id=str(obj.pk),
                name=obj.name or "",
                duration=timedelta(days=obj.duration or 0),
                percent_complete=obj.percent_complete or 0.0,
            )
        )

    @extend_schema_field(_EXTERNAL_LINK_SUMMARY_SCHEMA)
    def get_external_link_summary(self, obj: Task) -> dict[str, object]:
        """Assemble {count, worst_status} for the at-a-glance link glyph (#767).

        Reads the ``external_link_count`` / ``external_link_worst_rank`` annotations
        from annotate_tasks_queryset() and maps the worst rank back to a status
        string via :data:`LINK_STATUS_BY_RANK`. ``worst_status`` is null when the
        task has no live links (count 0, or the instance lacks the annotation, e.g.
        a nested/test serialization that bypassed the viewset).
        """
        from trueppm_api.apps.integrations.registry import LINK_STATUS_BY_RANK

        count = getattr(obj, "external_link_count", 0) or 0
        worst_rank = getattr(obj, "external_link_worst_rank", None)
        worst_status = (
            LINK_STATUS_BY_RANK.get(worst_rank) if count and worst_rank is not None else None
        )
        return {"count": count, "worst_status": worst_status}

    def get_spi(self, obj: Task) -> float | None:
        """Per-task Schedule Performance Index = earned% / planned% (#990).

        ``planned%`` is the fraction of the *active baseline* duration elapsed as
        of today; ``earned%`` is ``percent_complete``. SPI > 1 means ahead of the
        baseline; < 1 means behind. Mirrors the formula the board card used to
        derive in the browser, now server-owned so MCP/headless clients read it.

        Returns ``None`` when the task has no active-baseline annotation (the
        ``baseline_start``/``baseline_finish`` overlay is null) or has not started
        per baseline (no elapsed time) — the index is undefined, not zero.
        """
        baseline_start: date | None = getattr(obj, "baseline_start", None)
        baseline_finish: date | None = getattr(obj, "baseline_finish", None)
        if baseline_start is None or baseline_finish is None:
            return None
        # Floor a same-day baseline at 1 day so a 1-day task's SPI isn't suppressed.
        duration_days = max((baseline_finish - baseline_start).days, 1)
        # The already-loaded project when the queryset joined it; never a query per row.
        project = obj._state.fields_cache.get("project")
        today = _context_today(cast("dict[str, Any]", self.context), obj.project_id, project)
        elapsed_days = (today - baseline_start).days
        if elapsed_days <= 0:
            return None  # hasn't started per baseline
        planned_pct = min(100.0, elapsed_days / duration_days * 100.0)
        if planned_pct == 0:
            return None
        return round(obj.percent_complete / planned_pct, 3)

    def get_spi_band(self, obj: Task) -> str | None:
        """Threshold band for ``spi`` — on_track / at_risk / behind, or None.

        Thresholds (≥0.95 on track, ≥0.85 at risk, else behind) match the
        project-level SPI rollup (views.py project health) and the board-card chip
        so the verdict is identical wherever it renders. Returned as a plain string
        (not a Django enum) so drf-spectacular emits no shared enum component.
        """
        spi = self.get_spi(obj)
        if spi is None:
            return None
        if spi >= 0.95:
            return "on_track"
        if spi >= 0.85:
            return "at_risk"
        return "behind"

    def get_dwell_days(self, obj: Task) -> int | None:
        """Days the task has sat in its current status column (#992).

        The raw 'dwell' fact behind the stalled verdict: full calendar days since
        ``status_changed_at`` (when the task last entered its current status). None
        when the column was never stamped (legacy rows / never moved). Exposed
        alongside ``is_stalled`` so an MCP/headless client can re-threshold rather
        than inherit the web's 3-day policy (ADR-0115).
        """
        changed = obj.status_changed_at
        if changed is None:
            return None
        return (timezone.now() - changed).days

    def get_is_stalled(self, obj: Task) -> bool:
        """Server-owned 'stalled' verdict the board card renders (#992).

        A task is stalled when it has sat in its current status for more than 3 days
        *and* is not yet complete (``percent_complete < 100``). A complete task is
        never stalled regardless of dwell; a task whose column was never stamped
        (``status_changed_at`` is null) is treated as not stalled. Moving the policy
        server-side stops the web re-deriving it from ``status_changed_at`` and keeps
        the threshold consistent with ``dwell_days`` for headless clients.
        """
        if obj.percent_complete >= 100:
            return False
        dwell = self.get_dwell_days(obj)
        return dwell is not None and dwell > 3

    def get_readiness(self, obj: Task) -> str:
        """Derive board-card readiness from available task fields.

        Resolution order (highest specificity first):
        - baselined: task appears in the active baseline (baseline_start is annotated)
        - idea: no assignee AND still in BACKLOG (unrefined, uncommitted)
        - ready: has assignee + at least one predecessor dependency
        - estimated: has assignee without predecessors, OR promoted out of BACKLOG
                     without an assignee (committed but unowned — ADR-0047)

        Semantic boundary: 'idea' only applies while status == BACKLOG. Once a PM
        moves a card to any working column they have made a commitment decision;
        ghost styling is suppressed even if no assignee has been set yet.
        """
        if getattr(obj, "baseline_start", None) is not None:
            return "baselined"
        if obj.assignee_id is None:
            return "idea" if obj.status == TaskStatus.BACKLOG else "estimated"
        if getattr(obj, "has_predecessors", False):
            return "ready"
        return "estimated"

    @extend_schema_field(CUSTOM_FIELD_VALUE_MAP_SCHEMA)
    def get_custom_fields(self, obj: Task) -> dict[str, Any]:
        """Flat ``{field_id: typed value}`` map of this task's set custom-field values.

        Delegates to ``build_custom_fields_map`` (reads the prefetched
        ``custom_field_values`` cache — no per-task query); unset values are omitted so
        the board card renders nothing for them (docs/design/board-card-custom-fields.md).
        """
        from trueppm_api.apps.projects.custom_field_values import build_custom_fields_map

        return build_custom_fields_map(obj)

    @extend_schema_field(serializers.BooleanField())
    def get_is_untouched_seed(self, obj: Task) -> bool:
        """Was this row machine-written and never touched by a person since?

        Mirrors ``Task.objects.untouched_seeded()``'s two clauses, minus the window
        — the window is a caller policy (7 days for B4's sweep, 14 for the retention
        measurement), and folding either into a field would make the other read as a
        lie (ADR-0786 §5a).
        """
        return obj.seeded_at is not None and obj.edited_at is None

    @extend_schema_field(serializers.BooleanField())
    def get_is_deletable_untouched_seed(self, obj: Task) -> bool:
        """Would ``POST /tasks/delete-untouched-seeded/`` delete this row right now?

        Derived from the sweep's own two functions (``untouched_seeded`` and
        ``rows_whose_delete_spares_all_others``), never a copy of their rules, so the
        banner count cannot drift from what a click deletes (#5171). The set is a
        per-project fact, so it is computed once and cached on the serializer
        context; a row that is not even an untouched seed returns early and a
        project with no seeded rows costs nothing.
        """
        if obj.seeded_at is None or obj.edited_at is not None:
            return False
        # DRF types ``context`` as a read-only Mapping, but it is the shared root dict.
        context = cast("dict[str, Any]", self.context)
        # Per-request cache: the serializer context must never be shared across writes.
        cache: dict[Any, set[Any]] = context.setdefault("_deletable_untouched_seed_ids", {})
        ids = cache.get(obj.project_id)
        if ids is None:
            from trueppm_api.apps.projects.models import rows_whose_delete_spares_all_others

            candidates = Task.objects.untouched_seeded(obj.project_id).values_list("pk", flat=True)
            ids = rows_whose_delete_spares_all_others(candidates)
            cache[obj.project_id] = ids
        return obj.pk in ids

    @extend_schema_field(
        {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string", "format": "uuid"},
                    "item_name": {"type": "string"},
                    "added_by_name": {"type": "string", "nullable": True},
                    "added_at": {"type": "string", "format": "date-time"},
                    "goal_impact": {"type": "boolean"},
                    "status": {"type": "string"},
                },
                "required": ["id", "item_name", "added_at", "goal_impact", "status"],
            },
        }
    )
    def get_sprint_scope_changes(self, obj: Task) -> list[dict[str, Any]]:
        """Return scope-change audit rows for the sprint-scope indicator chip."""
        rows = self._scope_change_rows(obj)
        # A slip row (ADR-1485 D1) is a date decision on committed work, not a
        # mid-sprint addition: the chip (and the board's pending-review target
        # derived from it) lists injections only. Slips and removals (#5282) are read
        # from ``sprints/{id}/scope-changes/``, where each event carries its ``kind``.
        # A REVERTED injection is closed by a delete or move-out and can no longer be
        # decided, so it is not "added work awaiting review" either.
        rows = [r for r in rows if r.kind == "injection" and r.status != "reverted"]
        return [
            {
                # ADR-0102: the row id lets the client target the single
                # accept/reject endpoints (POST /scope-changes/{id}/accept|reject/)
                # for a per-item affordance on the board card and review panel.
                "id": str(r.pk),
                "item_name": r.item_name,
                "added_by_name": (
                    (r.added_by.get_full_name() or r.added_by.get_username())
                    if r.added_by
                    else None
                ),
                "added_at": r.added_at.isoformat(),
                "goal_impact": r.goal_impact,
                # ADR-0102: the accept-gate outcome (pending|accepted|rejected; reverted is
                # filtered out above).
                "status": r.status,
            }
            for r in rows
        ]

    def _scope_change_rows(self, obj: Task) -> list[Any]:
        """The task's ``SprintScopeChange`` rows: prefetched, else read once."""
        rows = getattr(obj, "_prefetched_sprint_scope_changes", None)
        if rows is not None:
            return list(rows)
        # Fallback for instances that bypass the annotated queryset (a create
        # response). Memoized so the two fields reading it share one query.
        memo: dict[Any, list[Any]] = self.__dict__.setdefault("_scope_rows_memo", {})
        if obj.pk not in memo:
            from trueppm_api.apps.projects.models import SprintScopeChange

            memo[obj.pk] = list(
                SprintScopeChange.objects.filter(task_id=obj.pk).select_related("added_by")
            )
        return memo[obj.pk]

    @extend_schema_field(PendingCommitmentSlipSerializer(allow_null=True))
    def get_pending_commitment_slip(self, obj: Task) -> dict[str, Any] | None:
        """The newest PENDING commitment slip for the task's sprint, or ``None``."""
        pending = [
            r
            for r in self._scope_change_rows(obj)
            # A row left behind by a move to another sprint can only be refused.
            if r.kind == "slip" and r.status == "pending" and r.sprint_id == obj.sprint_id
        ]
        if not pending:
            return None
        row = max(pending, key=lambda r: r.added_at)
        return {
            "scope_change_id": str(row.pk),
            "sprint_id": str(row.sprint_id),
            "proposed_start": row.proposed_start.isoformat() if row.proposed_start else None,
            "proposed_finish": row.proposed_finish.isoformat() if row.proposed_finish else None,
            "batch_id": str(row.batch_id) if row.batch_id else None,
            "reason": row.reason,
        }

    @extend_schema_field(MilestoneRollupPayloadSerializer(allow_null=True))
    def get_milestone_rollup(self, obj: Task) -> dict[str, Any] | None:
        """Sprint-driven rollup payload for milestone tasks (ADR-0074).

        Returns ``None`` for non-milestone tasks and for milestones with no
        live targeting sprints — both cases let the manual ``percent_complete``
        apply unchanged. Aggregated only — never includes per-assignee task
        lists or raw point counts (Morgan VoC guardrail, ADR-0074 §Broadcast
        payload shape).
        """
        if not obj.is_milestone:
            return None
        # Fast path (#999): TaskViewSet.list pre-computes every milestone in the
        # page in 2 queries and attaches the payload as ``_milestone_rollup``. The
        # sentinel distinguishes "batched, no targeting sprints → None" from "not
        # batched" (single retrieve / sync / nested) so only the latter falls back
        # to the per-milestone compute.
        batched = getattr(obj, "_milestone_rollup", _ROLLUP_UNSET)
        if batched is not _ROLLUP_UNSET:
            return cast("dict[str, Any] | None", batched)
        from trueppm_api.apps.projects.services import compute_milestone_rollup_payload

        return compute_milestone_rollup_payload(obj)

    def to_representation(self, instance: Task) -> dict[str, Any]:
        """Override percent_complete for summary tasks with duration-weighted child average.

        Uses the percent_complete_rollup annotation from TaskViewSet.get_queryset()
        to avoid one raw SQL query per summary task on list responses.

        Also overrides ``percent_complete`` on milestone tasks with their
        sprint-driven rollup value (ADR-0074) so the Gantt and the sprint card
        agree on a single number. Falls back to the stored field when the
        rollup is unavailable (basis="none" or no targeting sprints).
        """
        data = super().to_representation(instance)
        rollup = getattr(instance, "percent_complete_rollup", None)
        if rollup is not None:
            data["percent_complete"] = round(float(rollup), 2)
        # Milestone rollup wins over the stored value when available, so the
        # number the user edits via the sprint flows back as the number they
        # see in every surface.
        ms_rollup = data.get("milestone_rollup")
        if ms_rollup and ms_rollup.get("percent_complete") is not None:
            data["percent_complete"] = ms_rollup["percent_complete"]

        # ADR-0124 reason-privacy gate (#1135) — the Morgan surveillance boundary.
        # ``blocked_reason`` is contributor voice: readable ONLY by the task's
        # assignee or a user @-mentioned on it. For everyone else the key is
        # DROPPED from the payload (not nulled) so a non-authorized member has no
        # readable path to the reason text — the structured type/age/actor remain.
        # This is the single field-level gate the ADR introduces; the roll-ups and
        # standup omit reason entirely, so this serializer is the only surface that
        # ever returns it, and only to the two authorized parties.
        #
        # Short-circuit on a *non-empty* reason: an unblocked task has nothing to
        # protect (the field is ""), so we only consult the predicate — and only
        # incur its Mention lookup — for the handful of actually-blocked tasks in a
        # list, never once per row across a full board (N+1 avoidance).
        if data.get("blocked_reason"):
            from trueppm_api.apps.projects.blocker_services import can_read_blocker_reason

            request = self.context.get("request")
            user = getattr(request, "user", None) if request else None
            if not can_read_blocker_reason(instance, user):
                data.pop("blocked_reason", None)
        # Capability scope (#4814): an agent without Resources read gets the task
        # without its resource assignments and load flags. The keys are DROPPED, as
        # above, so "no assignments" is never asserted by an empty list.
        # Same for baseline-derived fields (#5118): without Baselines read the task
        # carries neither the snapshot dates nor anything computed against them.
        from trueppm_api.apps.projects.agent_scope import (
            strip_baseline_task_fields,
            strip_dependency_task_fields,
            strip_resource_task_fields,
        )

        request = self.context.get("request")
        strip_baseline_task_fields(data, request)
        strip_dependency_task_fields(data, request)
        return strip_resource_task_fields(data, request)

    def create(self, validated_data: dict[str, Any]) -> Task:
        """Create the task, auto-shifting the project start earlier when needed.

        #867: when the new task's ``planned_start`` precedes the project start,
        the project boundary is pulled back to it in the same transaction as the
        insert (``shift_project_start_if_needed``) so a sub-start task never
        persists as a ghost value. The prior start is stashed on the returned
        instance so the viewset can broadcast the project change.

        #2718: inline ``owners`` are applied after the insert, inside the same
        transaction, so a row composed with an ``@ana`` token can never commit carrying
        no owner — the failure that would look saved and silently contribute zero
        capacity (ADR-0774 §2).

        #3643: ``broadcast`` is suppressed when the context says so — see
        ``_owners_broadcast_enabled``.
        """
        owners = validated_data.pop("owners", None)
        # A new task is never committed work, so no commitment slip can apply.
        validated_data.pop("slip_reason", None)
        project = validated_data.get("project")
        candidate = validated_data.get("planned_start")
        # #2646: a task created with an estimate is an estimate write too. Without
        # this the row would read ``null`` (unknown), indistinguishable from a
        # grandfathered one. estimate_status is deliberately not touched here.
        if project is not None and any(
            validated_data.get(f) is not None for f in self._PERT_FIELDS
        ):
            validated_data["estimate_authority"] = self._estimate_authority_for(project)
        instance = super().create(validated_data)
        if owners:
            apply_task_owners(
                instance,
                owners,
                actor=self._request_user(),
                broadcast=self._owners_broadcast_enabled(),
            )
        if project is not None and candidate is not None:
            from trueppm_api.apps.projects.services import shift_project_start_if_needed

            shifted_from = shift_project_start_if_needed(project, candidate)
            if shifted_from is not None:
                # Dynamic marker the viewset reads to broadcast project_updated.
                instance._project_start_shifted_from = shifted_from  # type: ignore[attr-defined]
        return instance

    def update(self, instance: Task, validated_data: dict[str, Any]) -> Task:
        """Auto-set actual dates on status transitions and enforce estimate governance.

        Status transition rules:
        - Any → IN_PROGRESS: set actual_start = today if currently null
        - Any → REVIEW: set actual_finish = today (ADR-1153). actual_start is left
          alone — ADR-0136 is unchanged; see ``_apply_transition_actuals``
        - Any → COMPLETE: set actual_finish = today. actual_start is deliberately NOT
          set (ADR-0136 — the engine derives the span backward from the finish)
        - REVIEW/COMPLETE → reopened (any non-sign-off status): clear actual_finish.
          REVIEW ⇄ COMPLETE keeps it — both states mean delivered
        - NOT_STARTED + planned_start ≤ today (no explicit status): auto-promote
          to IN_PROGRESS. The unified Schedule/Board data-model rule (#336) says
          IN_PROGRESS means "actual work has begun" in both views; setting a
          today-or-past planned_start is the system-wide signal that work has
          started, regardless of which UI affordance the caller used (gutter
          promote, Gantt drag, drawer date edit, integration sync). Past dates
          also pin actual_start to planned_start so the historical start isn't
          overwritten by the auto-`actual_start = today` rule below.
        - Explicit values in the payload always take precedence over auto-set

        Also resets early_start when planned_start changes so the frontend's
        max(planned_start, early_start) logic doesn't snap the Gantt bar back
        to the pre-drag CPM value before the next CPM run completes.
        CPM will re-compute early_start correctly once it runs. A completed task keeps
        its dates when the new start is past its finish.

        Estimate governance:
        - If any PERT field is being written and the project is in SUGGEST_APPROVE
          mode, set estimate_status=pending. There is no role branch here, and none
          is needed: this method can only ever write 'pending' or null, so whoever
          reaches it cannot use it to approve anything.
        - In OPEN or PM_ONLY modes estimate_status is left null (not tracked).
        - estimate_status is never set by this method to 'accepted' — that path goes
          through the dedicated approve-estimates action on TaskViewSet.
        """
        # Popped before the helper chain: ``owners`` is not a model field, so it must
        # not reach ``super().update()``. Applied after the save so the assignment rides
        # the task write's transaction, CPM re-trigger, and board broadcast (ADR-0774).
        owners = validated_data.pop("owners", None)
        applied_slip = self._guard_commitment_slip(instance, validated_data)

        self._apply_project_start_shift(instance, validated_data)
        self._apply_date_gated_start_transition(instance, validated_data)
        self._apply_progress_auto_promote(instance, validated_data)
        self._apply_percent_complete_auto_status(instance, validated_data)
        self._reject_auto_status_injection_on_closed_sprint(instance, validated_data)
        self._apply_status_transition_side_effects(instance, validated_data)
        self._stamp_blocked_by(instance, validated_data)
        self._apply_estimate_governance(instance, validated_data)
        self._clear_placeholder_duration(instance, validated_data)

        # ADR-0151 (#414): apply the percent-complete policy when this edit changes
        # the task's duration, and record an audit event. Runs last so it sees the
        # final validated_data (e.g. a milestone's duration already zeroed) and can
        # set percent_complete before super().update() persists it.
        self._apply_duration_change_policy(instance, validated_data)
        # Last, so it judges the status the auto-transition helpers above settled on.
        self._guard_feed_eligibility_change(instance, validated_data)
        # After the status and percent helpers, so it sees whether this write leaves
        # the task complete.
        self._sync_early_start_to_planned(instance, validated_data)

        updated = super().update(instance, validated_data)
        if owners:
            apply_task_owners(
                updated,
                owners,
                actor=self._request_user(),
                broadcast=self._owners_broadcast_enabled(),
            )
        if applied_slip is not None:
            from trueppm_api.apps.projects.commitment_risk import notify_commitment_slip_assignee

            # After the save, so a write that also reassigns the task tells the new
            # assignee. Callers that say nothing get the notice: a silent write path is
            # the failure to avoid, and only the PATCH view sends its own.
            notify_commitment_slip_assignee(
                applied_slip,
                start_notice_follows=bool(self.context.get(RESCHEDULE_NOTICE_FOLLOWS)),
            )
        return updated

    def _clear_placeholder_duration(self, instance: Task, validated_data: dict[str, Any]) -> None:
        """Drop the "nobody gave this a duration" mark once a caller gives one (#2760).

        Re-sending the stored value counts: confirming that one day is right is the
        answer the mark was asking for. Two writes do not count, because the value sent
        does not become the author's estimate: one that leaves the row a milestone
        (duration is pinned to zero) and one on a container (``duration`` is the rollup
        and the estimate stays parked in ``own_estimate``).
        """
        if not instance.duration_is_placeholder or not self._caller_sent_duration:
            return
        if validated_data.get("is_milestone", instance.is_milestone):
            return
        if instance.own_estimate is not None:
            return
        validated_data["duration_is_placeholder"] = False

    def _guard_feed_eligibility_change(
        self, instance: Task, validated_data: dict[str, Any]
    ) -> None:
        """Refuse a status or type change the recalculation could not schedule.

        The CPM feed leaves out backlog, epic and recurring rows (ADR-0090, ADR-0105,
        #1772), so moving a task across that line changes which tasks are summaries
        without any structural operation: a backlog child committing turns its parent
        into a summary, and an FF/SF link into that parent — legal while it was a
        leaf to the engine — makes every later recalculation raise (#5046). The
        reverse direction can do the same through a summary link's leaf set. No edge
        is written, so the dependency write guard never runs; this asks the engine
        about the graph the write leaves behind
        (:func:`~trueppm_api.apps.projects.summary_link_guard.recalc_transition_block`).

        Only a write that actually flips the task's eligibility pays the project read,
        so an ordinary status move between committed states costs nothing. It runs on
        every caller of ``update`` — the REST PATCH, ``tasks/bulk`` rows and the mobile
        sync upload — and raises before any row is written, so a refusal reaches no
        on-commit broadcast. ``is_recurring`` is the third eligibility field but not a
        field of this serializer: its writer is ``TaskRecurrenceRuleViewSet``, which
        runs the same check when a rule is attached or detached.
        """
        from trueppm_api.apps.projects.summary_link_guard import (
            UnschedulableTaskChange,
            is_feed_eligible,
            recalc_transition_block,
        )

        written = {f: validated_data[f] for f in ("status", "type") if f in validated_data}
        if not written:
            return
        merged = {
            "status": instance.status,
            "type": instance.type,
            "is_recurring": instance.is_recurring,
            **written,
        }
        if is_feed_eligible(instance.status, instance.type, instance.is_recurring) == (
            is_feed_eligible(merged["status"], merged["type"], merged["is_recurring"])
        ):
            return
        block = recalc_transition_block(instance.project_id, changes={instance.pk: written})
        if block is None:
            return
        raise UnschedulableTaskChange("status" if "status" in written else "type", block.detail)

    def _owners_broadcast_enabled(self) -> bool:
        """Whether an inline ``owners`` write should fire its own board broadcast.

        ``True`` for the plain REST create/PATCH (``TaskViewSet``): that path applies
        exactly one row per request and has no coarser event of its own covering the
        assignment change, so ``assignment_*`` is the only WebSocket signal a
        connected client gets for it. Its context never sets
        ``suppress_owner_broadcast``, so this stays the default.

        ``False`` for both batch callers — ``TaskBulkView``
        (``task_bulk._row_serializer_context``) and the mobile sync upload
        (``sync.upload.apply_task_changes``) — via ``suppress_owner_broadcast`` in the
        context (#3643). Both endpoints already coalesce every row they touch into ONE
        ``tasks_bulk_mutated`` broadcast per request (``task_bulk._register_bulk_commit_hooks``
        and ``sync.views.ProjectSyncView._apply_and_record`` respectively — the latter
        added for #809, to stop a per-row broadcast from overflowing the channel-layer
        inbox under a reconnect storm), unconditionally covering any row an ``owners``
        write applied to. A per-entry ``assignment_*`` broadcast on top of either
        coarse event is pure duplicate load — the same reasoning
        ``apply_task_owners``'s own docstring documents for the recurring-occurrence
        sweep. Read from the context rather than a constructor argument because
        ``TaskSerializer`` is instantiated identically by every caller; only the
        context differs.
        """
        return not self.context.get("suppress_owner_broadcast", False)

    def _guard_commitment_slip(self, instance: Task, validated_data: dict[str, Any]) -> Any | None:
        """Run the ADR-1485 D1 commitment-slip guard before any part of this write.

        Every task date write that goes through this serializer (REST PATCH/PUT,
        the bulk edit, the sync push, token and agent writes on those routes) meets
        the guard here, after ``planned_finish`` has been resolved into
        ``duration``. Runs before any helper mutates ``instance`` so a deferred slip
        (``CommitmentSlipDeferred``) leaves the task untouched. Returns the row of a
        slip the caller's own authority applied, else ``None``.
        """
        from trueppm_api.apps.projects.services import guard_commitment_slip

        reason = validated_data.pop("slip_reason", "") or ""
        if self.context.get("commitment_slip_accepted"):
            # ``_apply_accepted_slip`` replaying a decided slip: this IS the acceptance.
            return None
        new_start = validated_data.get("planned_start")
        new_duration = validated_data.get("duration")
        if "planned_start" in validated_data and new_start == instance.planned_start:
            new_start = None
        if "duration" in validated_data and new_duration == instance.duration:
            new_duration = None
        if new_start is None and new_duration is None:
            return None
        return guard_commitment_slip(
            instance,
            new_start=new_start,
            new_duration=new_duration,
            request=self.context.get("request"),
            reason=reason,
            calendar_factory=lambda: self._composed_calendar_for(validated_data),
            defer_without_reason=bool(self.context.get("commitment_slip_defer_without_reason")),
        )

    def _apply_project_start_shift(self, instance: Task, validated_data: dict[str, Any]) -> None:
        """#867 auto-shift: pull the project start back to an earlier planned_start.

        A planned_start earlier than the project boundary pulls the project start
        back to it (same transaction as this write) rather than rejecting or
        clamping. The prior start is stashed on the instance so the viewset can
        broadcast project_updated and the UI can offer an undo.
        """
        if "planned_start" not in validated_data or validated_data["planned_start"] is None:
            return
        from trueppm_api.apps.projects.services import shift_project_start_if_needed

        shifted_from = shift_project_start_if_needed(
            instance.project, validated_data["planned_start"]
        )
        if shifted_from is not None:
            # Dynamic marker the viewset reads to broadcast project_updated.
            instance._project_start_shifted_from = shifted_from  # type: ignore[attr-defined]

    def _sync_early_start_to_planned(self, instance: Task, validated_data: dict[str, Any]) -> None:
        """Reset early_start when planned_start changes (avoids Gantt bar snap-back).

        Not when that would start completed work after it finished. The engine keeps
        such a task on its own dates, capped at the data date, and ``planned_start``
        yields to them, so writing the drop here would publish an inverted span until
        the recalculation puts it back. ``planned_start`` itself is stored as sent:
        the cap moves with the data date, so refusing it would make the same write
        legal one day and not the next.
        """
        if (
            "planned_start" not in validated_data
            or validated_data["planned_start"] == instance.planned_start
            or "early_start" in validated_data
        ):
            return
        planned_start = validated_data["planned_start"]
        # Complete as the engine reads it: a recorded finish or 100%.
        actual_finish = validated_data.get("actual_finish", instance.actual_finish)
        percent = validated_data.get("percent_complete", instance.percent_complete)
        complete = actual_finish is not None or (percent or 0) >= 100
        if (
            complete
            and planned_start is not None
            and instance.early_finish is not None
            and planned_start > instance.early_finish
        ):
            return
        validated_data["early_start"] = planned_start

    def _apply_date_gated_start_transition(
        self, instance: Task, validated_data: dict[str, Any]
    ) -> None:
        """Date-gated NOT_STARTED → IN_PROGRESS auto-transition (#336).

        Runs before the status-transition side effects so the injected status is
        treated as a normal transition (auto-``actual_start = today`` for today's
        drops; explicit ``actual_start = planned_start`` for past drops is set here
        so the IN_PROGRESS side-effect branch doesn't overwrite it).
        """
        from trueppm_api.apps.scheduling.services import project_today

        if (
            "planned_start" in validated_data
            and validated_data["planned_start"] is not None
            and "status" not in validated_data
            and instance.status == TaskStatus.NOT_STARTED
            # The project clock (#5213): the same "today" the data date and the
            # actual-date bound read, never the server's UTC date.
            and validated_data["planned_start"] <= project_today(instance.project)
        ):
            validated_data["status"] = TaskStatus.IN_PROGRESS
            if (
                validated_data["planned_start"] < project_today(instance.project)
                and "actual_start" not in validated_data
            ):
                validated_data["actual_start"] = validated_data["planned_start"]

    def _apply_progress_auto_promote(self, instance: Task, validated_data: dict[str, Any]) -> None:
        """Progress 0 → >0 auto-promote: NOT_STARTED → IN_PROGRESS (#362).

        Only fires for MEMBER+ so Viewers (who cannot write tasks in practice but
        may arrive via sync paths) do not trigger silent state transitions. Skipped
        when percent_complete goes straight to 100 — the percent=100 branch handles
        that path (REVIEW or COMPLETE, role-gated).
        """
        new_pc = validated_data.get("percent_complete")
        if (
            new_pc is not None
            and 0 < new_pc < 100
            and instance.percent_complete == 0
            and "status" not in validated_data
            and instance.status == TaskStatus.NOT_STARTED
        ):
            role = self._get_caller_role(instance.project)
            if role is not None and role >= Role.MEMBER:
                validated_data["status"] = TaskStatus.IN_PROGRESS
                if "actual_start" not in validated_data and not instance.actual_start:
                    from trueppm_api.apps.scheduling.services import project_today

                    # Project clock (#5213), as every actual-date stamp is.
                    validated_data["actual_start"] = project_today(instance.project)

    def _apply_percent_complete_auto_status(
        self, instance: Task, validated_data: dict[str, Any]
    ) -> None:
        """Option E auto-status on percent_complete=100 (#381 follow-up, VoC 2026-05-08).

        Contributors (role < ADMIN) drop work into REVIEW so a PM/PMO sign-off step
        is preserved; PMs and above flip straight to COMPLETE. The Review *column*
        is the governance gate — there is no separate "review pending" tag (Priya
        hard-NO'd that as distrust theater). Skipped when status is explicitly set in
        the same payload, when the card is already past sign-off (REVIEW/COMPLETE),
        or when the card is still BACKLOG (an idea jumping straight to done is an edge
        case that requires a manual promotion).
        """
        if (
            validated_data.get("percent_complete") == 100
            and "status" not in validated_data
            and instance.status not in (TaskStatus.COMPLETE, TaskStatus.REVIEW, TaskStatus.BACKLOG)
        ):
            role = self._get_caller_role(instance.project)
            if role is not None and role >= Role.ADMIN:
                validated_data["status"] = TaskStatus.COMPLETE
            else:
                validated_data["status"] = TaskStatus.REVIEW

    def _reject_auto_status_injection_on_closed_sprint(
        self, instance: Task, validated_data: dict[str, Any]
    ) -> None:
        """#2680 follow-up: close the auto-status blind spot in the closed-sprint freeze.

        ``_reject_status_change_on_closed_sprint`` (in ``validate()``) only ever
        sees ``status`` when the caller put it in the payload directly. But three
        auto-status side effects above — ``_apply_date_gated_start_transition``
        (a ``planned_start`` in the past/today), ``_apply_progress_auto_promote``
        (a ``percent_complete`` 0 → >0), and ``_apply_percent_complete_auto_status``
        (``percent_complete`` reaching 100) — inject ``status`` into
        ``validated_data`` *after* ``validate()`` has already passed, with no
        ``status`` key in the original payload for that check to see. Without this,
        a plain PATCH of `planned_start` or `percent_complete` alone — no `status`
        field at all — would silently promote a closed-sprint task's status,
        defeating the very guard #2680 added. Re-run the same freeze here, once
        all three injectors have run and before the transition side effects below
        consume the (possibly injected) value.

        Raising here (rather than only in ``validate()``) still surfaces as a
        normal 400: ``ATOMIC_REQUESTS`` wraps the request in a transaction, and
        DRF's exception handler calls ``set_rollback()`` on any raised
        ``APIException`` (``ValidationError`` included), so any side effect this
        ``update()`` already applied above (e.g. the project-start shift) is
        rolled back along with it — nothing partially commits.
        """
        new_status = validated_data.get("status")
        if new_status is None or new_status == instance.status:
            return
        sprint = instance.sprint
        if sprint is not None and sprint.state == SprintState.COMPLETED:
            raise serializers.ValidationError(
                {
                    "status": (
                        "This task belongs to a closed sprint and can no longer change status."
                    )
                }
            )

    def _apply_status_transition_side_effects(
        self, instance: Task, validated_data: dict[str, Any]
    ) -> None:
        """Auto-set actual dates and remaining effort on a status transition."""
        new_status = validated_data.get("status")
        old_status = instance.status

        if new_status and new_status != old_status:
            self._apply_transition_actuals(instance, validated_data, new_status, old_status)

        # Reopening from COMPLETE restores remaining_points from the commitment baseline.
        if (
            new_status
            and new_status != TaskStatus.COMPLETE
            and old_status == TaskStatus.COMPLETE
            and "remaining_points" not in validated_data
        ):
            validated_data["remaining_points"] = instance.story_points

    def _apply_transition_actuals(
        self,
        instance: Task,
        validated_data: dict[str, Any],
        new_status: str,
        old_status: str,
    ) -> None:
        """Auto-set actual_start/actual_finish/remaining_points for the target status.

        "Today" is the project clock (``project_today``, #5213): the stamped date is
        the one the data date and the actual-date future bound read, so a stamp made
        in a project's local evening is not a server-UTC tomorrow.
        """
        from trueppm_api.apps.scheduling.services import project_today

        today = project_today(instance.project)

        # Reopening out of a sign-off state: clear actual_finish unless explicitly
        # provided. Checked first so it applies regardless of the target status.
        # REVIEW joined COMPLETE here in ADR-1153 (#3529) and is not separable from
        # the REVIEW stamp below: stamping a finish on the way into REVIEW without
        # clearing it on the way out would strand a stale actual_finish on a
        # REVIEW → IN_PROGRESS reopen, leaving the engine pinning a task as finished
        # while it is being worked (``engine._is_complete`` reads actual_finish alone).
        #
        # Clearing is about REOPENING, which is why the destination matters too: both
        # sign-off states mean "delivered", so REVIEW ⇄ COMPLETE keeps the recorded
        # finish rather than clearing and re-stamping it. That preserves the date the
        # work actually finished (stamped on entry to REVIEW) instead of overwriting it
        # with the day the PM got round to signing off.
        leaving_signoff = old_status in (TaskStatus.COMPLETE, TaskStatus.REVIEW)
        entering_signoff = new_status in (TaskStatus.COMPLETE, TaskStatus.REVIEW)
        if leaving_signoff and not entering_signoff and "actual_finish" not in validated_data:
            validated_data["actual_finish"] = None

        if new_status == TaskStatus.IN_PROGRESS:
            if "actual_start" not in validated_data and not instance.actual_start:
                validated_data["actual_start"] = today

        elif new_status == TaskStatus.REVIEW:
            # REVIEW means "work is done, awaiting sign-off", so the finish date is
            # known at this moment — stamp it (ADR-1153, #3529). This is the highest
            # -volume completion path: a contributor marking percent_complete=100 is
            # auto-routed here by _apply_percent_complete_auto_status, and before
            # ADR-1153 that path recorded no actuals at all. The row was already
            # complete to the engine (Task._coerce_signoff_percent forces
            # percent_complete=100 in this status, and _is_complete reads that), so
            # this does not newly mark it done — it anchors its pin on a real finish
            # instead of the project start (ADR-0136 _pinned_placement).
            #
            # We still do NOT invent an actual_start: a card that jumped to done
            # without ever being IN_PROGRESS never recorded a start, and stamping
            # "today" would collapse the schedule bar (the scheduler treats a
            # start == finish == today task as a single day). Leaving it null lets the
            # progress-aware CPM pass derive the historical full-duration span
            # backward from the finish instead (ADR-0136, unchanged by ADR-1153). A
            # genuine actual_start recorded at IN_PROGRESS, or an explicit payload
            # value, is kept.
            if "actual_finish" not in validated_data:
                validated_data["actual_finish"] = today

        elif new_status == TaskStatus.COMPLETE:
            # Stamp only when no finish is recorded yet — the same "don't overwrite a
            # real date" rule the IN_PROGRESS branch applies to actual_start. Load-
            # bearing since ADR-1153 made REVIEW stamp a finish: without the
            # ``instance.actual_finish is None`` guard, signing off a REVIEW task would
            # overwrite the date the work actually finished with the day the PM got
            # round to approving it. It also preserves an imported actual on a legacy
            # row taken straight to COMPLETE.
            if "actual_finish" not in validated_data and instance.actual_finish is None:
                validated_data["actual_finish"] = today
            # Intentionally do not auto-set actual_start here — see the REVIEW
            # branch above. When no real start was recorded the engine derives
            # the full-duration span backward from actual_finish (ADR-0136),
            # which is more truthful than pinning start to "today".
            # Zero out remaining effort when work is done.
            if "remaining_points" not in validated_data:
                validated_data["remaining_points"] = 0

    def _stamp_blocked_by(self, instance: Task, validated_data: dict[str, Any]) -> None:
        """Stamp blocked_by (the actor) on the unblocked→blocked transition (ADR-0124, #1135).

        Model.save() stamps blocked_since and clears the structured fields on
        unflag, but blocked_by needs the request user — which only the serializer
        has. Detected by the same empty→non-empty edge the task.blocked notification
        uses (the idempotency key); re-saving an already-blocked task does not
        re-stamp the actor.
        """
        if "blocked_reason" in validated_data:
            old_blocked = bool((instance.blocked_reason or "").strip())
            new_blocked = bool((validated_data.get("blocked_reason") or "").strip())
            if new_blocked and not old_blocked:
                request = self.context.get("request")
                user = getattr(request, "user", None) if request else None
                if user is not None and getattr(user, "is_authenticated", False):
                    validated_data["blocked_by"] = user

    def _apply_estimate_governance(self, instance: Task, validated_data: dict[str, Any]) -> None:
        """Mark estimate_status pending when a PERT field's *value* actually changes.

        estimate_status is in ``Meta.read_only_fields``, so a client-supplied value is
        dropped before it reaches ``validated_data`` and this hook is the only thing
        that writes the field on the PATCH path. That read-only declaration is the
        enforcement — this hook cannot be, because it fires only when a PERT duration
        is co-written, and a payload carrying estimate_status alone would sail past it
        (#2570). approve-estimates remains the only path to 'accepted' *over the task
        API*; it writes the model directly and so is unaffected by the read-only
        declaration. The MS Project and seed importers also write 'accepted' directly
        on the model (ADR-0093 Q4), bypassing the serializer. Importing into an
        *existing* project requires Project Manager (msproject/views.py), but the
        create-from-import and seed-import endpoints require only authentication —
        what makes them safe is not a role gate but that they only ever create a new
        project/program on which the caller immediately becomes Owner. Neither can
        reach an existing task.

        ADR-0766 (#2597): gating on ``self._PERT_FIELDS & set(validated_data)`` alone
        keys off *payload presence*, not an actual change — a client that re-sends a
        PERT field's current value (e.g. a debounced blur-PATCH that fires without an
        edit) would silently downgrade an already-``accepted`` estimate. ``changed``
        below compares each present field against the stored instance value so a
        true no-op write leaves ``estimate_status`` untouched. A field going from a
        value to ``None`` (or vice versa) still counts as changed — clearing an
        estimate is a real edit, not a no-op. Both branches (SUGGEST_APPROVE and the
        OPEN/PM_ONLY clear-to-None branch) are gated the same way: a mode transition
        can leave a stale non-null ``estimate_status`` on a task from a prior
        governance mode, so even the "clear tracking" branch must not fire on a
        payload that re-sends identical values.
        """
        present = self._PERT_FIELDS & set(validated_data)
        if not present:
            return
        changed = any(validated_data[f] != getattr(instance, f) for f in present)
        if not changed:
            return
        project = instance.project
        if project.estimation_mode == EstimationMode.SUGGEST_APPROVE:
            validated_data["estimate_status"] = EstimateStatus.PENDING
        else:
            # OPEN or PM_ONLY: clear status tracking — not applicable.
            validated_data["estimate_status"] = None
        # "Not tracked" must not erase *who could author this* (#2646). When the edit
        # leaves no estimate value at all, there is nothing to attribute, so the
        # authority is cleared rather than stamped onto an empty range.
        still_estimated = any(
            validated_data.get(f, getattr(instance, f)) is not None for f in self._PERT_FIELDS
        )
        validated_data["estimate_authority"] = (
            self._estimate_authority_for(project) if still_estimated else None
        )

    @staticmethod
    def _estimate_authority_for(project: Project) -> str | None:
        """The ``estimate_authority`` to stamp for an estimate written in ``project``.

        ``pm_only`` -> ``pm_authored`` (the write path refuses below Role.ADMIN),
        ``open`` -> ``open``, ``suggest_approve`` -> ``None`` (``estimate_status``
        carries the trust level there). Shared by create and update so the two
        paths cannot drift.
        """
        if project.estimation_mode == EstimationMode.PM_ONLY:
            return EstimateAuthority.PM_AUTHORED
        if project.estimation_mode == EstimationMode.OPEN:
            return EstimateAuthority.OPEN
        return None

    def _apply_duration_change_policy(self, instance: Task, validated_data: dict[str, Any]) -> None:
        """Apply the duration-change percent policy and record an audit event (ADR-0151).

        Fires only when a user edit actually changes ``duration`` on a non-milestone
        task that has progress (``percent_complete > 0``). Summary tasks are excluded
        implicitly: ``validate`` rejects setting their ``%``, so their stored value is
        0 and the ``> 0`` guard skips them. The CPM cascade path is deliberately not
        touched — it moves dates, not planned durations (ADR-0151 §5).

        - ``keep`` (default): leave ``%`` untouched — the PM-entered value is source
          of truth.
        - ``prorate``: scale ``% = round(old% * old_dur / new_dur, 1)`` clamped to
          [0,100], unless the same payload set ``%`` explicitly (the caller wins).
        - ``confirm``: keep ``%`` server-side; the client offers an inline re-estimate.

        Records exactly one :class:`~.models.TaskDurationChangeEvent` and stashes a
        marker the viewset reads to broadcast ``task_duration_changed`` on commit.
        """
        if "duration" not in validated_data or instance.is_milestone:
            return
        new_duration = validated_data["duration"]
        old_duration = instance.duration
        old_pct = instance.percent_complete or 0.0
        if new_duration == old_duration or old_pct <= 0:
            return

        from .task_duration_settings import resolve_effective_duration_policy

        policy = resolve_effective_duration_policy(instance.project)

        percent_after: float | None = None
        if (
            policy == DurationChangePercentPolicy.PRORATE
            and new_duration > 0
            and "percent_complete" not in validated_data
        ):
            prorated = round(old_pct * old_duration / new_duration, 1)
            prorated = max(0.0, min(100.0, prorated))
            validated_data["percent_complete"] = prorated
            percent_after = prorated
        # keep / confirm leave % untouched server-side (confirm defers to the client).

        request = self.context.get("request")
        actor = None
        if request is not None:
            user = getattr(request, "user", None)
            if user is not None and getattr(user, "is_authenticated", False):
                actor = user

        # Record the sprint only when the task is in an *active* sprint, so the
        # event can surface on the live burndown / changes log (ADR-0151 §6).
        sprint = None
        if instance.sprint_id:
            candidate = instance.sprint
            if candidate is not None and candidate.state == SprintState.ACTIVE:
                sprint = candidate

        TaskDurationChangeEvent.objects.create(
            task=instance,
            actor=actor,
            old_duration=old_duration,
            new_duration=new_duration,
            percent_complete_at_change=old_pct,
            percent_complete_after=percent_after,
            policy_applied=policy,
            source=DurationChangeSource.USER_EDIT,
            sprint=sprint,
        )

        # Dynamic marker the viewset reads to broadcast task_duration_changed.
        instance._duration_change_event = {  # type: ignore[attr-defined]
            "task_id": str(instance.pk),
            "old_duration": old_duration,
            "new_duration": new_duration,
            "percent_complete_at_change": old_pct,
            "percent_complete_after": percent_after,
            "policy_applied": str(policy),
        }


class TaskWriteWarningSerializer(serializers.Serializer[Any]):
    """One entry of the non-blocking ``warnings`` array on a task write (ADR-0101).

    Schema-only: the array is assembled in ``TaskViewSet`` from tripped warn-level
    guardrails and from body keys the write ignored (#2899). Declared here so the
    published contract carries the shape rather than leaving a client to discover it
    from a live response.
    """

    rule = serializers.CharField(
        help_text=(
            "Stable machine identifier for the warning — a guardrail rule id, or "
            "``dropped_fields`` when the request body carried keys the write ignored."
        )
    )
    detail = serializers.CharField(help_text="Human-readable explanation for the client notice.")


class TaskCreateSerializer(TaskSerializer):
    """The task **create** body, including the two placement keys read off raw request data.

    ``parent_id`` and ``is_subtask`` are deliberately read-only on :class:`TaskSerializer`
    (ADR-0743 / #2585): a writable declaration would reach PATCH and the sync upload, where
    it lets any Member relocate a row past every create-time placement guard. The create
    path therefore reads both straight off ``request.data`` — which left them honored on
    POST but absent from the published request schema entirely, so an integrator reading
    only the schema could not discover how to create a child task at all (#2898).

    This subclass exists **for schema generation only** — it is never used to deserialize.
    It restores the two keys as optional, write-only inputs so ``TaskCreateRequest``
    documents the create contract the server actually implements. Neither key is honored on
    PATCH; use ``POST /api/v1/projects/{project_pk}/tasks/{id}/reparent/`` to move an
    existing task.
    """

    parent_id = serializers.UUIDField(
        required=False,
        allow_null=True,
        write_only=True,
        help_text=(
            "Place the new task as the last child of this task. Omit to append at root "
            "level. Honored on create only — a PATCH ignores it and returns a "
            "``dropped_fields`` warning; use the reparent action instead."
        ),
    )
    is_subtask = serializers.BooleanField(
        required=False,
        write_only=True,
        help_text=(
            "Create the task as a drawer subtask of ``parent_id`` rather than a structural "
            "WBS node. Requires ``parent_id``, and the parent must not already have a "
            "structural child. Honored on create only."
        ),
    )

    # ltree: drf-spectacular cannot resolve the field type, so declaring it here keeps
    # these schema-only components from re-emitting the resolution error once each.
    wbs_path = serializers.CharField(
        read_only=True,
        allow_null=True,
        help_text="Server-derived WBS path (ADR-0743). Never client-writable.",
    )

    class Meta(TaskSerializer.Meta):
        # Both placement keys are declared writable above, so they must leave
        # read_only_fields — DRF refuses a field that is both declared and listed there.
        read_only_fields = [
            name
            for name in TaskSerializer.Meta.read_only_fields
            if name not in ("parent_id", "is_subtask", "wbs_path")
        ]


class TaskWriteResponseSerializer(TaskSerializer):
    """A task write response: the task, plus the optional ``warnings`` array.

    Schema-only, for the same reason as :class:`TaskCreateSerializer` — the
    ``warnings`` key is attached by the viewset after the serializer has run, so without
    this the published 200/201 shape omits a key the endpoint really returns (#2899).
    ``required=False``: warnings are absent on the common clean write.
    """

    # Not ``read_only``: drf-spectacular adds every read-only field to a response
    # component's ``required`` list, and warnings are absent on the common clean write —
    # a required-but-missing key is exactly the declared-vs-actual drift the API fuzz job
    # exists to catch (#2515). The field is never deserialized, so writability is inert.
    warnings = serializers.ListField(
        child=TaskWriteWarningSerializer(),
        required=False,
        help_text=(
            "Non-blocking notices about this write, added by the viewset after "
            "serialization. Read-only in practice: a value sent by a client is ignored. "
            "Present only when a warn-level guardrail tripped or the body carried keys "
            "the write did not apply."
        ),
    )

    # ltree: drf-spectacular cannot resolve the field type, so declaring it here keeps
    # these schema-only components from re-emitting the resolution error once each.
    wbs_path = serializers.CharField(
        read_only=True,
        allow_null=True,
        help_text="Server-derived WBS path (ADR-0743). Never client-writable.",
    )

    class Meta(TaskSerializer.Meta):
        fields = [*TaskSerializer.Meta.fields, "warnings"]
        read_only_fields = [
            name for name in TaskSerializer.Meta.read_only_fields if name != "wbs_path"
        ]


@extend_schema_serializer(deprecate_fields=["actor"])
class TaskDurationChangeEventSerializer(serializers.ModelSerializer[TaskDurationChangeEvent]):
    """Read serializer for a task's duration-change audit events (ADR-0151, #414).

    Powers ``GET /api/v1/tasks/{id}/duration-events/`` and is the API surface the
    deferred desktop affordance and the future activity timeline (ADR-0096) read.
    ``actor_name`` is denormalized so a client can render attribution without a
    second round trip; ``null`` for automated (non-user) events. ``actor_id`` is the
    API's one name for the acting user's id; ``actor`` carries the same value and is
    deprecated for one minor release (#4479).
    """

    actor_id = serializers.IntegerField(
        read_only=True,
        allow_null=True,
        help_text="The user who changed the duration. NULL for automated sources.",
    )
    actor_name = serializers.SerializerMethodField()

    class Meta:
        model = TaskDurationChangeEvent
        fields = [
            "id",
            "task",
            "actor",
            "actor_id",
            "actor_name",
            "old_duration",
            "new_duration",
            "percent_complete_at_change",
            "percent_complete_after",
            "policy_applied",
            "source",
            "sprint",
            "created_at",
        ]
        read_only_fields = fields

    def get_actor_name(self, obj: TaskDurationChangeEvent) -> str | None:
        """Display name of the actor, or ``None`` for automated events."""
        if obj.actor is None:
            return None
        name: str = obj.actor.get_full_name() or obj.actor.get_username()
        return name


class SprintDurationChangeEventSerializer(serializers.Serializer[Any]):
    """One duration-change event in a sprint's changes-log (ADR-0151)."""

    # Documentation-only: the per-sprint aggregate is built as plain dicts in
    # ``services.sprint_duration_change_payload`` (so the changes-log renders task
    # attribution without a second round trip), and this class exists purely to give
    # ``GET /api/v1/sprints/{id}/duration-events/`` a truthful OpenAPI component —
    # it published a ``Sprint`` before #2583. Deliberately NOT
    # ``TaskDurationChangeEventSerializer``: the per-sprint rows denormalize
    # ``task_name``/``actor_name`` and drop ``source``/``sprint``, so reusing the
    # per-task serializer would publish a second contract the endpoint does not meet.
    # Keep these fields in lockstep with ``sprint_duration_change_payload``; the
    # declared-vs-actual test in ``tests/test_openapi_response_conformance.py``
    # fails if they drift.

    id = serializers.UUIDField(read_only=True)
    task_id = serializers.UUIDField(read_only=True)
    task_name = serializers.CharField(read_only=True, allow_null=True)
    old_duration = serializers.IntegerField(read_only=True)
    new_duration = serializers.IntegerField(read_only=True)
    percent_complete_at_change = serializers.FloatField(read_only=True)
    # Non-null only when the policy actually mutated % (prorate); the client
    # renders the "% recalculated" line only then.
    percent_complete_after = serializers.FloatField(read_only=True, allow_null=True)
    # ChoiceField, not CharField: the sibling per-task component publishes
    # TaskDurationChangePercentPolicyEnum for the same underlying field, and an SDK that got a bare
    # `string` from one endpoint and an enum from the other would have to hand-write
    # the union back. Reuses the existing enum component rather than minting a second.
    policy_applied = serializers.ChoiceField(
        choices=DurationChangePercentPolicy.choices, read_only=True
    )
    actor_id = serializers.IntegerField(read_only=True, allow_null=True)
    actor_name = serializers.CharField(read_only=True, allow_null=True)
    created_at = serializers.DateTimeField(read_only=True)


class TaskReorderSerializer(serializers.Serializer[Any]):
    """Validate the body for POST /api/v1/projects/{pk}/tasks/reorder/.

    Accepts the sibling list for a single WBS parent level and returns the new
    wbs_path for every repositioned task so the frontend can update its cache
    without a full refetch.

    parent_path: ltree string of the parent task (e.g. "1.2") or empty string
        for the root level.  The server validates that all ordered_ids are
        live siblings under this parent.
    ordered_ids: UUIDs of the siblings in the desired order.  Every live sibling
        under parent_path must appear — partial lists are rejected to prevent
        ambiguous gaps in the WBS sequence.
    """

    # Labels are positional integers (_build_wbs_path), so a path is digits joined by
    # dots. An unvalidated string reaches ltree casts and an f-string regex in the
    # view: "\x1b" raised a Postgres ltree syntax error, which surfaced as a 500.
    parent_path = serializers.RegexField(
        r"^(\d+(\.\d+)*)?$",
        allow_blank=True,
        default="",
        error_messages={"invalid": "parent_path must be dot-separated integers, e.g. 1.2."},
    )
    ordered_ids = serializers.ListField(
        child=serializers.UUIDField(),
        min_length=1,
    )


class TaskBulkItemSerializer(serializers.Serializer[Any]):
    """A single operation within a bulk task request.

    op: "create" | "update" | "delete" | "reparent"
    id: required for update/delete/reparent; omitted (or null) for create.
    data: task fields — all optional for update, required fields apply for create. An
        update may send ``planned_start`` as ``{"shift_days": N}``. A reparent takes
        ``parent_id`` alone (ADR-1732).
    """

    OP_CHOICES = ("create", "update", "delete", "reparent")

    op = serializers.ChoiceField(choices=OP_CHOICES)
    # Deliberately NOT a UUIDField, and deliberately not required on `create`.
    #
    # Not required: task row ids are client-minted UUIDs (ADR-0772), so a create may
    # carry its own primary key. Absent, the server mints one — which keeps today's
    # callers working.
    #
    # Not a UUIDField: a `UUIDField` fails the whole *request* on one malformed id,
    # because a child-serializer error inside a `ListField` aborts the list. Under the
    # 207 contract a malformed id must be a per-row `malformed_id` rejection correlated
    # by `index`, so parsing moves into the apply loop (`row_identity.parse_row_uuid`),
    # which also keeps it ahead of any ORM query — an unparseable id reaching
    # `filter(pk__in=…)` is a Django-core error DRF does not catch, i.e. a 500 (#1730).
    id = serializers.CharField(required=False, allow_null=True, allow_blank=True)
    data = ArbitraryValueMapField(required=False, default=dict)  # type: ignore[assignment]


class TaskBulkDependencySerializer(serializers.Serializer[Any]):
    """One proposed dependency edge inside a bulk task request (ADR-0772 §3).

    Endpoints are plain task UUIDs — never positional (``predecessor_index``) and
    never by name. Both were rejected as design options rather than left
    unimplemented: under per-row 207 partial application a positional reference may
    point at an op that was not applied, and names are not unique. Because a row's
    UUID is real before the row has reached the server, an edge inside the same batch
    needs no reference syntax at all, and forward references (naming a task whose
    ``create`` appears later in ``operations``) are legal.
    """

    # CharField for the same per-row-rejection reason as TaskBulkItemSerializer.id.
    predecessor = serializers.CharField()
    successor = serializers.CharField()
    dep_type = serializers.CharField(required=False, default="FS")
    lag = serializers.IntegerField(required=False, default=0)
    # Present only so a caller-supplied edge id can be REJECTED rather than silently
    # ignored: client-minted ids are scoped to Task alone (ADR-0772 §3).
    id = serializers.CharField(required=False, allow_null=True)


class TaskBulkDependencyBucketSerializer(serializers.Serializer[Any]):
    """The ``dependencies`` bucket: links to create, or links of this project to delete.

    One or the other per request, so a rejected entry's ``index`` names one list.
    """

    created = serializers.ListField(
        child=TaskBulkDependencySerializer(),
        required=False,
        default=list,
        max_length=TASK_BULK_MAX_DEPENDENCIES,
    )
    deleted = serializers.ListField(
        child=serializers.CharField(),
        required=False,
        default=list,
        max_length=TASK_BULK_MAX_DEPENDENCIES,
        help_text=(
            "Ids of links between two tasks of this project. A cross-project link is "
            "`not_found` here; delete it with `DELETE /dependencies/{id}/`."
        ),
    )

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        if attrs.get("created") and attrs.get("deleted"):
            raise serializers.ValidationError("Send created or deleted links, not both.")
        return attrs


#: Caller-declared provenance for rows this batch *creates* (#3038, ADR-0786).
#:
#: ``TaskBulkView`` is shared by several unrelated web gestures — the keyboard
#: ``⌘⌥P`` phase-adopt create, and paste-many — and nothing about the request
#: shape otherwise tells them apart, so ``source_kind`` defaulted to ``HAND`` for
#: all of them, including pasted rows. Rather than infer origin from a header or
#: from op count (fragile, and un-auditable after the fact), the caller states it
#: explicitly and the server validates it against a closed set. Only ``paste`` is
#: real today: no other web/mobile caller of this endpoint has a distinct
#: provenance to declare. Add an entry here only when a genuine new caller needs
#: one — a declared-but-unused origin is the same trap ``TaskSource.PASTE`` was in
#: before this fix.
TASK_BULK_ORIGIN_SOURCE_KINDS: dict[str, str] = {"paste": TaskSource.PASTE}


class TaskBulkPlacementSerializer(serializers.Serializer[Any]):
    """The ``place_by_dependencies`` action (ADR-1485 D5, #5132), see ``task_placement``."""

    task_ids = serializers.ListField(
        child=serializers.UUIDField(),
        min_length=1,
        # The existing bulk cap: a placement is one ``planned_start`` update per task.
        max_length=TASK_BULK_MAX_OPERATIONS,
        help_text="The selected tasks, in list order. `chain_in_list_order` follows it.",
    )
    floor_date = serializers.DateField(
        help_text=(
            "Start-no-earlier-than floor written to every placed task. The engine "
            "places each one after its predecessors, and never before this date."
        )
    )
    unlinked = serializers.ChoiceField(
        choices=["leave", "chain_in_list_order", "start_on_floor"],
        help_text=(
            "What happens to selected tasks with no dependency edge: `leave` them "
            "unwritten, `chain_in_list_order` (finish-to-start, in `task_ids` order; "
            "creates dependencies, so it needs the dependency permission), or "
            "`start_on_floor`."
        ),
    )
    slip_reason = serializers.CharField(
        required=False,
        allow_blank=True,
        max_length=2000,
        help_text=(
            "Reason recorded when a caller holding the sprint accept authority places "
            "committed work past its sprint's end (ADR-1485 D1). Without it such a task "
            "is reported unplaceable rather than moved."
        ),
    )

    def validate_task_ids(self, ids: list[Any]) -> list[Any]:
        if len({str(i) for i in ids}) != len(ids):
            raise serializers.ValidationError("A task is listed more than once.")
        return ids


class DeletedTaskSerializer(serializers.Serializer[Any]):
    """One row a delete removed. ``cascaded`` rows went with a deleted ancestor."""

    id = serializers.UUIDField()
    name = serializers.CharField()
    type = serializers.CharField()
    wbs_path = serializers.CharField(allow_blank=True)
    cascaded = serializers.BooleanField(
        help_text="True when the row was removed because a row above it was deleted."
    )


class RemovedLinkSerializer(serializers.Serializer[Any]):
    """One dependency a delete removed. Undo brings it back."""

    id = serializers.UUIDField()
    predecessor = serializers.UUIDField()
    successor = serializers.UUIDField()
    dep_type = serializers.CharField()


class DeleteSprintImpactSerializer(serializers.Serializer[Any]):
    """What a delete took out of an active sprint (#5282)."""

    scope_change_id = serializers.UUIDField()
    kind = serializers.ChoiceField(
        choices=["injection", "removal"],
        help_text=(
            "`removal`: a committed task left the sprint and the leads are notified. "
            "`injection`: a task still awaiting acceptance was withdrawn, silently."
        ),
    )
    sprint = serializers.UUIDField()
    sprint_name = serializers.CharField()
    task = serializers.UUIDField()
    points = serializers.IntegerField(allow_null=True)
    points_before = serializers.IntegerField()
    points_after = serializers.IntegerField()


class DeleteActorSerializer(serializers.Serializer[Any]):
    """Who made the delete."""

    id = serializers.IntegerField()
    name = serializers.CharField()


class TaskDeleteReceiptSerializer(serializers.Serializer[Any]):
    """What one delete removed, and the token that undoes it (ADR-1719)."""

    deleted = DeletedTaskSerializer(many=True)
    links_removed = RemovedLinkSerializer(many=True)
    epic_children = serializers.ListField(
        child=serializers.UUIDField(),
        help_text="Live tasks still linked to a deleted epic. They keep the link.",
    )
    sprint_impact = DeleteSprintImpactSerializer(many=True)
    forecast_change = serializers.JSONField(
        allow_null=True,
        help_text=(
            "Always null: the schedule is recalculated after the delete commits, and the "
            "recalculation event announces the result."
        ),
    )
    actor = DeleteActorSerializer()
    retention_days = serializers.IntegerField(
        allow_null=True,
        help_text="How long Trash keeps the tasks before they are purged. Null for no limit.",
    )
    undo_token = serializers.CharField()
    expires_at = serializers.DateTimeField(
        help_text="Until then `undo_token` means Undo. After it, a restore is from Trash."
    )


class TaskRestoreSerializer(serializers.Serializer[Any]):
    """Optional body for ``POST /tasks/{id}/restore/``."""

    undo_token = serializers.CharField(
        required=False,
        help_text="The delete receipt's token. Omit it to restore from Trash.",
    )


class TaskBatchRestoreSerializer(serializers.Serializer[Any]):
    """Body for ``POST /tasks/restore/``."""

    undo_token = serializers.CharField(help_text="The delete receipt's token.")


class TaskBulkSerializer(serializers.Serializer[Any]):
    """Validate the body for POST /api/v1/projects/{pk}/tasks/bulk/.

    Accepts a list of create/update/delete/reparent operations plus an optional
    ``dependencies`` bucket, and applies them per row inside a single transaction.
    Returns 207 with ``applied`` / ``rejected`` / ``skipped`` (see ``task_bulk``).
    Or, instead of ``operations``, one ``place_by_dependencies`` action (ADR-1485 D5),
    reported under ``placement``.
    """

    operations = serializers.ListField(
        child=TaskBulkItemSerializer(),
        min_length=1,
        # Required unless the request is a placement; an explicit ``[]`` still 400s on
        # ``min_length`` (a default bypasses field validation, an empty list does not).
        required=False,
        default=list,
        # ADR-0772 requires a cap; the endpoint had none, so a batch was bounded only
        # by DATA_UPLOAD_MAX_MEMORY_SIZE and the global per-user throttle. Enforced
        # here rather than only documented — the absence of an enforced cap is exactly
        # how the ADR came to assert one that did not exist.
        max_length=TASK_BULK_MAX_OPERATIONS,
    )
    dependencies = TaskBulkDependencyBucketSerializer(required=False)
    # Optional and defaulting to null rather than "hand": a caller that says
    # nothing gets today's behavior (HAND) unchanged, matching TaskSource.HAND
    # being the model field's own default (#3038).
    origin = serializers.ChoiceField(
        choices=list(TASK_BULK_ORIGIN_SOURCE_KINDS),
        required=False,
        allow_null=True,
        default=None,
    )

    place_by_dependencies = TaskBulkPlacementSerializer(required=False)

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # A placement is a whole request on its own: mixing it with hand-written rows
        # would leave two answers to "what is this task's start" in one batch.
        placement = attrs.get("place_by_dependencies")
        links = attrs.get("dependencies") or {}
        has_links = bool(links.get("created") or links.get("deleted"))
        if placement is None and not attrs.get("operations") and not has_links:
            raise serializers.ValidationError(
                {
                    "operations": [
                        "Send operations, dependencies, or a place_by_dependencies action."
                    ]
                }
            )
        if placement is not None and (attrs.get("operations") or attrs.get("dependencies")):
            raise serializers.ValidationError(
                {
                    "place_by_dependencies": [
                        "A placement cannot be combined with operations or dependencies."
                    ]
                }
            )
        return attrs

    def validate_operations(self, ops: list[dict[str, Any]]) -> list[dict[str, Any]]:
        # Catch duplicate IDs within a single bulk request. This stays a whole-request
        # 400 rather than becoming a per-row rejection: a batch that both updates and
        # deletes the same row has no defensible per-row answer — the ordering of
        # concurrent operations on one row is undefined, so the request itself is the
        # thing that is malformed, not either row.
        #
        # A move and an update of one row are the exception: they write different columns,
        # so they apply in the order sent ("put these under Phase 2 and assign them").
        #
        # Compared as UUIDs, because one id has several spellings. A malformed id is
        # compared as sent; its row is rejected later.
        ids_seen: set[tuple[Any, bool]] = set()
        for op in ops:
            task_id = op.get("id")
            if task_id:
                key = (parse_row_uuid(task_id) or task_id, op["op"] == "reparent")
                if key in ids_seen:
                    raise serializers.ValidationError(f"Duplicate id {task_id} in operations list.")
                ids_seen.add(key)

        # A batch's moves are one act with one Undo, recorded as the outline before and
        # after them (ADR-0880). A create or a delete in between would be part of that
        # difference, and the Undo would put back paths around a row it does not know.
        kinds = {op["op"] for op in ops}
        if "reparent" in kinds and kinds & {"create", "delete"}:
            raise serializers.ValidationError(
                "A batch that moves tasks can also update tasks, but not create or delete "
                "them. Send the creates and deletes in a separate request."
            )

        # Batch-wide ``owners`` budget (#3643). ``MAX_TASK_OWNERS_PER_WRITE`` bounds a
        # single row at 100, but this endpoint builds one ``TaskSerializer`` per
        # operation — up to ``TASK_BULK_MAX_OPERATIONS`` of them — so the per-row cap
        # alone still lets 500 rows x 100 owners compose 50,000 entries in one
        # request. Summed here, at the whole-request 400 stage, rather than as a
        # per-row rejection: like the duplicate-id check above, there is no
        # principled subset of *rows* to blame for a budget that is spent across all
        # of them. `op.get("data")` is still the raw, not-yet-deeply-validated
        # per-row payload at this point (`TaskBulkItemSerializer.data` is a bare
        # `DictField`), so a non-list `owners` counts as zero here and is left for
        # `TaskSerializer`'s own field validation to reject with the proper message.
        total_owners = sum(
            len(owners)
            for op in ops
            if isinstance(owners := (op.get("data") or {}).get("owners"), list)
        )
        if total_owners > TASK_BULK_MAX_OWNERS:
            raise serializers.ValidationError(
                MSG_TOO_MANY_OWNERS_IN_BATCH.format(
                    actual=total_owners, max_length=TASK_BULK_MAX_OWNERS
                )
            )
        return ops


class TaskClassificationSerializer(serializers.Serializer[Any]):
    """Validate the body for PATCH /api/v1/projects/{pk}/tasks/classification/.

    One declaration about a subtree, on two orthogonal axes (ADR-0790, #2735). The
    server resolves the row set from ``wbs_path`` — the caller names only the root.
    """

    subtree = serializers.UUIDField()
    #: False classifies the root alone. The popover previews "this task" against "this
    #: task and its N descendants", so the distinction is a caller choice, not a mode.
    cascade = serializers.BooleanField(
        required=False,
        default=True,
        help_text="Include everything beneath the task, not only the task itself.",
    )
    governance_class = serializers.ChoiceField(
        choices=GovernanceClass.choices,
        required=False,
        allow_null=True,
        default=None,
        help_text=GOVERNANCE_CLASS_HELP,
    )
    delivery_mode = serializers.ChoiceField(
        choices=DeliveryMode.choices, required=False, allow_null=True, default=None
    )
    #: Defaults true, and that default is what makes cascading safe to try: explicit
    #: per-task governance (``parent_governance_inherited=False``) survives a cascade.
    preserve_governance_overrides = serializers.BooleanField(
        required=False,
        default=True,
        help_text="Leave a governance label that was set on a task directly.",
    )
    #: Governs the GOVERNANCE axis on a milestone row only. ``delivery_mode`` is never
    #: written to a milestone under any value — see ``task_classification._classify_row``.
    skip_milestones = serializers.BooleanField(
        required=False,
        default=True,
        help_text=(
            "Leave the governance label of milestones. Their delivery mode is never changed."
        ),
    )

    def validate_delivery_mode(self, value: str | None) -> str | None:
        """Reject ``milestone`` as a cascade target.

        A cascade that converts a phase into a gate is not a classification — it is a
        structural edit that also has to zero every row's duration to keep
        ``is_milestone ⟺ delivery_mode ⟺ duration=0`` true. Setting one row to a
        milestone stays a single PATCH through ``TaskSerializer``, which reconciles all
        three signals together.
        """
        if value == DeliveryMode.MILESTONE:
            raise serializers.ValidationError(
                "A cascade cannot convert tasks into milestones — set is_milestone on "
                "the individual task instead."
            )
        return value

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        """At least one axis must be named.

        A whole-request 400 rather than a 200 reporting nothing: a call that declares
        neither axis cannot be anything but a client bug, and answering it with a
        successful-looking empty report hides that.
        """
        if attrs.get("governance_class") is None and attrs.get("delivery_mode") is None:
            raise serializers.ValidationError(
                "Provide governance_class, delivery_mode, or both — the two axes are "
                "independent and a cascade must name at least one."
            )
        return attrs


class TaskClassificationAxisSerializer(serializers.Serializer[Any]):
    """One axis's outcome block. Response-shape only — never used to parse input."""

    requested = serializers.CharField()
    applied = serializers.IntegerField()
    unchanged = serializers.IntegerField()
    #: ``null`` on an axis with no inherit bit — NOT ``0``. Zero would assert "there
    #: were no overrides" (a claim about the data) where the truth is "this axis cannot
    #: have one" (a claim about the model). Only ``governance_class`` carries the bit.
    overrides_kept = serializers.IntegerField(allow_null=True)
    has_inherit_bit = serializers.BooleanField()


class TaskClassificationSkipSerializer(serializers.Serializer[Any]):
    """A row left unclassified on at least one axis."""

    id = serializers.UUIDField()
    code = serializers.CharField()
    #: Which axes were withheld from this row — a milestone under
    #: ``skip_milestones=false`` still takes its governance, so the skip is
    #: axis-specific rather than whole-row.
    axes = serializers.ListField(child=serializers.CharField())
    message = serializers.CharField()


class TaskClassificationResponseSerializer(serializers.Serializer[Any]):
    """200 response for the subtree classification cascade (ADR-0790 §5).

    An axis the request omitted is absent from the response entirely, rather than
    present with zeroed counters that read as "nothing matched".
    """

    subtree = serializers.UUIDField()
    matched = serializers.IntegerField()
    # #3306: rows actually saved, as distinct from `matched` (rows the subtree
    # resolved) and from the per-axis `applied` tallies, which count row-per-AXIS and
    # therefore cannot be summed into a row count. The client's receipt needs a unit
    # the caller can verify against the grid, and this is the only one it cannot
    # derive: a row written on one axis and withheld on the other appears in exactly
    # one per-axis total, so `governance.applied + delivery_mode.applied` is neither
    # rows nor columns.
    rows_written = serializers.IntegerField()
    governance = TaskClassificationAxisSerializer(required=False)
    delivery_mode = TaskClassificationAxisSerializer(required=False)
    skipped = TaskClassificationSkipSerializer(many=True)
    # ADR-0810 (#2756): null when the cascade changed nothing (ADR-0790 §7's
    # no-op case) — nothing was recorded, so there is nothing to key an Undo
    # affordance off.
    operation_id = serializers.UUIDField(allow_null=True)
    # #3304: whether the CALLER'S ROLE may undo — not whether this cascade left
    # anything to undo, which is what `operation_id` above already says. Apply is
    # `IsProjectPlanAuthor` and the undo endpoint is Admin+, so a Member gets a 200
    # here and a 403 there; a client that offers Undo on the 200 alone offers a
    # control that cannot work. Kept orthogonal to `operation_id` so a `false`
    # never has to mean two different things.
    can_undo = serializers.BooleanField()


class TaskClassificationQuerySerializer(TaskClassificationSerializer):
    """Query of GET /api/v1/projects/{pk}/tasks/{task}/classification/.

    The cascade's own body minus the root, which the path names. Both axes are optional:
    naming neither reads the current state, naming one asks what the cascade would do.
    """

    subtree = None  # type: ignore[assignment]

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        """Unlike the cascade, naming no axis is the ordinary read."""
        return attrs


class TaskModeCountsSerializer(serializers.Serializer[Any]):
    """Tasks per delivery mode. Milestones are left out: a gate is not a mode of work."""

    waterfall = serializers.IntegerField()
    scrum = serializers.IntegerField()
    kanban = serializers.IntegerField()


class TaskGovernanceCountsSerializer(serializers.Serializer[Any]):
    """Rows per governance label held now: the row itself and everything under it."""

    flow = serializers.IntegerField()
    gated = serializers.IntegerField()
    hybrid = serializers.IntegerField()


class TaskGovernanceOptionCountsSerializer(serializers.Serializer[Any]):
    """Rows a cascade to each governance label would change."""

    flow = serializers.IntegerField()
    gated = serializers.IntegerField()
    hybrid = serializers.IntegerField()


class TaskClassificationOptionsSerializer(serializers.Serializer[Any]):
    """Rows each choice would change, the phases inside the branch included."""

    delivery_mode = TaskModeCountsSerializer()
    governance_class = TaskGovernanceOptionCountsSerializer()


class TaskRollupBasisChangeSerializer(serializers.Serializer[Any]):
    """How the row's percent is worked out, before and after."""

    before = serializers.ChoiceField(choices=ROLLUP_BASIS_CHOICES)
    after = serializers.ChoiceField(choices=ROLLUP_BASIS_CHOICES)


class TaskCountChangeSerializer(serializers.Serializer[Any]):
    """A count of tasks, before and after."""

    before = serializers.IntegerField()
    after = serializers.IntegerField()


class TaskClassificationPreviewSerializer(serializers.Serializer[Any]):
    """What the cascade described by the query would do. Nothing is written."""

    rows_changed = serializers.IntegerField()
    milestones_skipped = serializers.IntegerField()
    overrides_kept = serializers.IntegerField(
        help_text="Rows that keep the governance label set on them directly."
    )
    rolls_up_as = TaskRollupBasisChangeSerializer()
    velocity_sampled_tasks = TaskCountChangeSerializer(
        help_text=(
            "Open Scrum tasks with story points. The Monte Carlo forecast samples these "
            "from the team's velocity once the team has a velocity history."
        )
    )


class TaskClassificationStateSerializer(serializers.Serializer[Any]):
    """One task's delivery mode and governance label, explained."""

    task_id = serializers.UUIDField()
    qualified_id = serializers.CharField(
        required=False, help_text="Project-qualified task reference, such as PLAT-T-10."
    )
    delivery_mode = serializers.ChoiceField(choices=DeliveryMode.choices)
    governance_class = serializers.ChoiceField(
        choices=GovernanceClass.choices,
        help_text=GOVERNANCE_CLASS_HELP,
    )
    default_delivery_mode = serializers.ChoiceField(choices=DeliveryMode.choices)
    default_governance_class = serializers.ChoiceField(choices=GovernanceClass.choices)
    rolls_up_as = serializers.ChoiceField(
        choices=ROLLUP_BASIS_CHOICES,
        help_text=(
            "How this row's percent complete is worked out. A phase takes it from the tasks "
            "inside it, never from its own delivery_mode, and reads `mixed` when they differ."
        ),
    )
    mode_counts = TaskModeCountsSerializer(
        help_text="The tasks inside this row, by mode. Phases are not counted. All zero on a task."
    )
    governance_counts = TaskGovernanceCountsSerializer(
        help_text=(
            "This row and every row under it, by the governance label each holds now. "
            "Unlike `mode_counts`, phases and milestones are counted."
        )
    )
    milestones_not_counted = serializers.IntegerField()
    delivery_mode_changed_by = serializers.CharField(allow_null=True)
    delivery_mode_changed_at = serializers.DateTimeField(
        allow_null=True, help_text="Null when the value has not changed since the task was created."
    )
    governance_class_changed_by = serializers.CharField(allow_null=True)
    governance_class_changed_at = serializers.DateTimeField(allow_null=True)
    options = TaskClassificationOptionsSerializer()
    preview = TaskClassificationPreviewSerializer(
        allow_null=True, help_text="Null unless the query names an axis."
    )


# Class-body syntax can't declare a field named with a leading underscore; add it here.
TaskClassificationStateSerializer._declared_fields["_provenance"] = AnswerProvenanceSerializer()


class BaselineTaskSerializer(serializers.ModelSerializer[BaselineTask]):
    """Read-only snapshot of a single task within a baseline.

    ``finish_at_day_start`` says which edge of ``finish`` the snapshotted task sat
    on (#4197): true for a milestone shown at the start of its day, whose finish is
    the same working-time point as the end of the previous working day. Compare a
    baseline finish to a current one in working time, not by subtracting days. Null
    for a baseline captured before the reading was recorded.
    """

    class Meta:
        model = BaselineTask
        fields = [
            "task_id",
            "task_name",
            "start",
            "finish",
            "finish_at_day_start",
            "duration",
            "actual_start",
            "actual_finish",
        ]
        read_only_fields = fields


class BaselineSerializer(serializers.ModelSerializer[Baseline]):
    """List / create response shape for Baseline.

    task_count is annotated by BaselineViewSet.get_queryset() and is read-only.
    name is optional on create — the view supplies an auto-generated default.
    """

    task_count = serializers.IntegerField(read_only=True, default=0)

    class Meta:
        model = Baseline
        fields = [
            "id",
            "project",
            "name",
            "created_by",
            "created_at",
            "is_active",
            "has_cpm_dates",
            "task_count",
        ]
        # is_active is read-only here: the single-active-baseline invariant
        # (deactivate-others + DB partial-unique constraint) is owned solely by
        # BaselineActivateView. A direct serializer write would bypass that flow
        # and could raise an unhandled IntegrityError → HTTP 500 (#1349).
        read_only_fields = [
            "id",
            "project",
            "created_by",
            "created_at",
            "is_active",
            "has_cpm_dates",
        ]
        # name is optional on create — the view auto-generates "Baseline N" when omitted.
        extra_kwargs = {"name": {"required": False, "allow_blank": True}}


class BaselineRenameSerializer(serializers.ModelSerializer[Baseline]):
    """PATCH body for renaming a baseline: ``name`` and nothing else.

    A baseline is a frozen record; only its label is editable. Every other field
    is absent from ``fields``, so DRF drops it silently: ``is_active`` stays owned
    by the activate endpoint / baseline decisions (#1349) and the BaselineTask
    snapshot is never reachable from here. Uniqueness per project mirrors create.
    """

    class Meta:
        model = Baseline
        fields = ["name"]
        extra_kwargs = {"name": {"required": True, "allow_blank": False}}

    def validate_name(self, value: str) -> str:
        # CharField trims whitespace, so a whitespace-only name becomes "" and is
        # rejected by allow_blank=False before this runs; only uniqueness is checked here.
        instance = self.instance
        if (
            instance is not None
            and Baseline.objects.filter(
                project_id=instance.project_id, name=value, is_deleted=False
            )
            .exclude(pk=instance.pk)
            .exists()
        ):
            raise serializers.ValidationError(
                f"A baseline named '{value}' already exists for this project."
            )
        return value


class BaselineDetailSerializer(BaselineSerializer):
    """Retrieve response — includes the full task snapshot."""

    tasks = BaselineTaskSerializer(many=True, read_only=True)

    class Meta(BaselineSerializer.Meta):
        fields = [*BaselineSerializer.Meta.fields, "tasks"]


class CycleDetectedError(Exception):
    """Internal signal raised by ``DependencySerializer.validate`` when a proposed
    edge would close a cycle on the expanded leaf graph.

    Caught by ``DependencyViewSet.create`` / ``update`` and converted to a
    structured ``400 {"code": "cyclic_dependency", "detail": "cyclic_dependency",
    "offending": [...], "cycle": [...]}`` response — ``detail``/``cycle`` are
    deprecated legacy aliases of ``code``/``offending`` kept for one minor
    (#3800). Bypasses DRF's :class:`serializers.ValidationError` because that
    class wraps string fields in ``ErrorDetail`` lists, which mangles the shape
    the frontend expects (see ADR-0055).
    """

    def __init__(self, cycle: list[dict[str, str]]) -> None:
        self.cycle = cycle
        super().__init__("Cyclic dependency detected.")


def _cycle_readable_project_ids(request: Any, project_ids: set[Any]) -> set[Any]:
    """The subset of ``project_ids`` whose tasks a cycle refusal may name (#4588).

    Read paths use it too, to decide which related task ids and names a response
    carries (dependency activity events, project changelog link ends and other
    cross-project task references).

    A cross-project edge is cycle-checked over the whole program (ADR-0120 D1),
    so the cycle path can run through tasks the caller cannot read — in a third
    project, or in an endpoint project the caller reaches only through a
    program role. The caller may always see the two tasks they linked (the
    caller labels those by task id, not here); every other node is labeled only
    when the caller can read its project: a live ``ProjectMembership`` on a
    project that is not trashed (:func:`live_member_project_ids`, the #4577
    floor). Endpoint projects get no exemption — authority to *reference* a task
    (the D5 consent gate's ``_can_read`` admits a program member) is not
    authority to read the rest of its project.

    The policy deliberately follows ``_far_endpoint_labeler`` (the dependency
    activity feed), not the ADR-0120 D5 minimal card: program membership alone
    does not label a node here, even though a program member is shown a
    counterpart task's id/title/hex_id on the dependency card and the program
    schedule. That makes this refusal stricter than those reads for a
    program-only member — a node they could read through an edge they can see
    may still arrive blank. Erring that way costs a generic label in a toast;
    erring the other way discloses tasks with no edge to anything the caller can
    see.

    An agent token is additionally intersected with the team MCP opt-out
    (ADR-0678). Agent tokens reach the ``DependencyViewSet`` read actions
    (#5006), but this cycle path runs only on writes, which
    ``TokenReadOnlyMethods`` refuses for an agent token, so the opt-out branch
    is defense in depth. Fails closed: no request means nothing is readable.

    One query for the membership set regardless of path length (plus one for the
    opt-out set, agent tokens only); it runs only once a cycle has been found.
    """
    from trueppm_api.apps.access.permissions import live_member_project_ids
    from trueppm_api.apps.projects.mcp_settings import mcp_visible_project_ids

    if not project_ids or request is None:
        return set()
    member_of = live_member_project_ids(getattr(request, "user", None), list(project_ids))
    visible = mcp_visible_project_ids(request)
    if visible is not None and member_of:
        member_of &= set(visible.filter(pk__in=member_of))
    return member_of


def _page_readable_project_ids(
    serializer: serializers.BaseSerializer[Any], project_ids: set[Any]
) -> set[Any]:
    """:func:`_cycle_readable_project_ids` with a per-serializer cache (#5383).

    A project key is part of a qualified id, so one is only printed for a project
    the caller can read. Callers pass every id the page will ask about, so a list
    costs one membership query rather than one per row.
    """
    # Held on the root so every row of a list shares it.
    cache: dict[Any, bool] = serializer.root.__dict__.setdefault("_readable_project_cache", {})
    missing = {pid for pid in project_ids if pid not in cache}
    if missing:
        found = _cycle_readable_project_ids(serializer.context.get("request"), missing)
        cache.update({pid: pid in found for pid in missing})
    return {pid for pid in project_ids if cache[pid]}


def _page_rows(serializer: serializers.BaseSerializer[Any], obj: Any) -> Any:
    """Every row of the list being serialized, or just ``obj`` on a detail read."""
    parent = serializer.parent
    if isinstance(parent, serializers.ListSerializer) and parent.instance is not None:
        return parent.instance
    return [obj]


#: REST body text for :class:`MilestoneRollupLockedError`. The bulk endpoint words
#: its per-row rejection differently on purpose (it is one row of many); the REST
#: and sync-upload bodies are the same response and share this one string.
MSG_MILESTONE_ROLLUP_LOCKED = (
    "This milestone's progress is rolled up from its linked sprint(s) "
    "and cannot be edited manually. Close or unlink the sprint to edit."
)


class TaskWriteRefusal(APIException):
    """Base for the structured refusals ``TaskSerializer.validate`` raises.

    Each subclass carries the whole ``{"code", "detail", "suggested_action"}`` body
    a client branches on, built once by :meth:`body`. They bypass DRF's
    :class:`serializers.ValidationError` on purpose: a field-level ``ErrorDetail``'s
    ``code`` is dropped from the JSON body, so a ``ValidationError`` would reach an
    HTTP client as a bare message string (ADR-0055).

    They derive from :class:`APIException` (status 400) rather than plain
    ``Exception`` so that **every** writer reusing ``TaskSerializer`` inherits the
    400 mapping. As plain exceptions they escaped ``is_valid()`` and reached DRF's
    handler as an unstructured 500 on any path without its own ``except`` arm — the
    mobile sync upload among them — and a 5xx tells an offline client to retry a
    refusal forever. ``is_valid()`` still does not swallow them (DRF's
    ``run_validation`` catches only ``ValidationError``), so the paths that map them
    by hand — ``TaskViewSet`` and the bulk row helper — keep their exact behavior;
    the exception handler is the net for every path that does not.
    """

    # No ``default_code`` here: the base is never raised, and each subclass's code
    # is the wire ``code`` a client branches on.
    status_code = status.HTTP_400_BAD_REQUEST
    message: str = ""
    suggested_action: str = ""

    def __init__(self) -> None:
        super().__init__(detail=self.body())

    def body(self) -> dict[str, str]:
        """The JSON body a client receives — identical on REST and sync upload."""
        return {
            "code": str(self.default_code),
            "detail": self.message,
            "suggested_action": self.suggested_action,
        }


#: Sprint states whose undated BACKLOG-status tasks may not be dated directly
#: (#2984). The status half of the predicate lives in the guard: the gutter renders
#: read-only only the BACKLOG rows of these sprints, because a committed (non-BACKLOG)
#: sprint task floors to the sprint window and draws a real, draggable bar.
#: COMPLETED and CANCELLED are absent on purpose: COMPLETED has its own status
#: freeze, and the issue scoped this guard to the live states.
_SPRINT_STATES_LOCKING_DATES: frozenset[str] = frozenset(
    {SprintState.PLANNED.value, SprintState.ACTIVE.value}
)

#: REST and sync-upload body text for :class:`SprintCommittedDatesLockedError`.
MSG_SPRINT_COMMITTED_DATES_LOCKED = (
    "This backlog task is targeted at a planned or active sprint and has no scheduled "
    "date. Its timing comes from the sprint; remove it from the sprint to date it directly."
)


class SprintCommittedDatesLockedError(TaskWriteRefusal):
    """Raised by ``TaskSerializer.validate`` when a write dates an undated BACKLOG
    task in a PLANNED or ACTIVE sprint (#2984, sprint sovereignty).

    The stable ``sprint_committed_dates_locked`` code lets a client map the refusal
    to the same read-only affordance ``dates_locked_by_sprint`` declares.
    """

    default_code = "sprint_committed_dates_locked"
    message = MSG_SPRINT_COMMITTED_DATES_LOCKED
    suggested_action = "remove_from_sprint"


class ProgressAnchorError(TaskWriteRefusal):
    """Raised by ``TaskSerializer.validate`` when ``percent_complete > 0`` lacks
    a schedule anchor.

    A task must have either a ``planned_start`` date or a sprint assignment before
    progress can be recorded. Enforces the "no ghost progress" invariant — a task
    cannot have meaningful completion without being scheduled (ADR-0057 Q5).

    ADMIN+ users are exempt so project managers can correct imported data.
    """

    default_code = "progress_requires_anchor"
    message = MSG_PROGRESS_NEEDS_ANCHOR
    suggested_action = "set_planned_start"

    def __init__(self, *, agile: bool = False) -> None:
        # Per-instance, not the class attribute: an agile project resolves the
        # missing anchor by assigning a sprint, a waterfall one by dating the task
        # (#473). ``agile`` defaults to False so every other raise site keeps the
        # original ``set_planned_start`` body.
        if agile:
            self.suggested_action = "assign_sprint"
        super().__init__()


class MilestoneRollupLockedError(TaskWriteRefusal):
    """Raised by ``TaskSerializer.validate`` when ``percent_complete`` is written
    on a milestone task that has one or more live targeting sprints.

    A milestone whose progress rolls up from linked sprint(s) cannot be
    edited manually — the rolled-up value is the source of truth. PMs who
    need to override unlink or close the sprint first; subsequent edits
    unlock automatically (ADR-0074). The stable ``milestone_rollup_locked`` code
    lets the UI map it to its lock affordance without scraping a message.
    """

    default_code = "milestone_rollup_locked"
    message = MSG_MILESTONE_ROLLUP_LOCKED
    suggested_action = "unlink_or_close_sprint"


class ZeroDurationNotMilestoneError(TaskWriteRefusal):
    """Raised by ``TaskSerializer.validate`` when a write lands ``duration = 0``
    on a row that is not a milestone (#3265).

    ADR-0325's invariant — ``is_milestone`` iff ``delivery_mode='milestone'`` iff
    ``duration = 0`` — was enforced downward only, so a bare ``duration: 0``
    landed a state the ADR says cannot exist and every consumer keying on
    ``is_milestone`` read as work with no duration.
    """

    default_code = "zero_duration_not_milestone"
    message = MSG_ZERO_DURATION_NOT_MILESTONE
    suggested_action = "set_is_milestone"


class PriorityRankDirectWriteError(TaskWriteRefusal):
    """Raised by ``TaskSerializer.validate`` when an update changes ``priority_rank``.

    Body: ``{"code": "reorder_deprecated", "detail": ..., "endpoint": ...}``.
    """

    default_code = "reorder_deprecated"
    message = (
        "priority_rank cannot be written directly. Use POST /api/v1/tasks/{id}/reorder instead."
    )

    def body(self) -> dict[str, str]:
        """The base body with ``endpoint`` in place of ``suggested_action``."""
        return {
            "code": str(self.default_code),
            "detail": self.message,
            "endpoint": "tasks/{id}/reorder",
        }


class GuardrailBlockedError(TaskWriteRefusal):
    """Raised by ``TaskSerializer.validate`` when a sprint assignment trips a
    guardrail rule the project has escalated to BLOCK (ADR-0101 §3).

    Carries the offending ``rule`` key, so the body is
    ``{"code": "guardrail_blocked", "rule": ..., "detail": ..., "suggested_action": ...}``.
    A block is overridable only by removing the offending state, never
    silently — so unlike the warn path there is no override token. The frontend
    maps the stable ``rule`` code to its block affordance and fix-it copy.

    The human sentence is stored as ``message``, not ``detail``: on an
    :class:`APIException`, ``detail`` is the whole rendered body.
    """

    default_code = "guardrail_blocked"

    def __init__(self, rule: str, detail: str, suggested_action: str) -> None:
        self.rule = rule
        self.message = detail
        self.suggested_action = suggested_action
        super().__init__()

    def body(self) -> dict[str, str]:
        """The base body with ``rule`` after ``code`` — the REST key order."""
        return {
            "code": str(self.default_code),
            "rule": self.rule,
            "detail": self.message,
            "suggested_action": self.suggested_action,
        }


# Outcome-language warning copy keyed by rule (ADR-0101 Tier 1). Deliberately phrased
# in terms of the *consequence* ("double-counts in velocity"), never WBS structural
# jargon ("WBS L1 root", "summary task") — the agile personas (Alex/Morgan) reject
# PM vocabulary leaking into their surfaces. The web client mirrors these strings;
# the server returns them so a non-web API caller gets the same guidance.
GUARDRAIL_WARNING_COPY: dict[str, str] = {
    "summary_in_sprint": (
        "This double-counts in velocity — its child tasks already carry the points."
    ),
    "phase_in_sprint": ("Phases group work; assign the tasks inside it to the sprint instead."),
    "task_outside_sprint_window": (
        "This is scheduled outside the sprint's dates — it won't finish in the sprint."
    ),
    "recurring_in_sprint": "Recurring tasks aren't counted in sprint velocity.",
}

GUARDRAIL_SUGGESTED_ACTION: dict[str, str] = {
    "summary_in_sprint": "assign_child_tasks",
    "phase_in_sprint": "assign_child_tasks",
    "task_outside_sprint_window": "align_dates_or_sprint",
    "recurring_in_sprint": "remove_from_sprint",
}


def evaluate_sprint_guardrails(
    *,
    has_children: bool,
    is_phase: bool,
    is_recurring: bool,
    task_start: date | None,
    task_finish: date | None,
    sprint_start: date | None,
    sprint_finish: date | None,
) -> list[str]:
    """Pure guardrail evaluator: return the rule keys a sprint assignment trips.

    Pure function of the supplied state so it can run identically server-side and
    in the offline web/mobile client (ADR-0101: rules must evaluate wherever the
    task data lives, with no network dependency). Returns rule keys in a stable
    order; an empty list means the assignment is clean.

    ``is_phase`` (a WBS L1 root) is a *more specific* case of ``has_children`` — when
    a task is both, we report ``phase_in_sprint`` only, so the user sees one precise
    notice rather than two overlapping ones.
    """
    rules: list[str] = []
    if is_phase:
        rules.append("phase_in_sprint")
    elif has_children:
        rules.append("summary_in_sprint")
    if is_recurring:
        rules.append("recurring_in_sprint")
    if (
        task_start is not None
        and task_finish is not None
        and sprint_start is not None
        and sprint_finish is not None
        and (task_finish < sprint_start or task_start > sprint_finish)
    ):
        rules.append("task_outside_sprint_window")
    return rules


class ProjectGuardrailPolicySerializer(serializers.Serializer[Any]):
    """Read/write serializer for a project's guardrail policy (ADR-0101 §3).

    ``levels`` is a ``{rule_key: "warn"|"block"}`` map; unknown keys are rejected so
    a typo can't silently no-op. ``effective_levels`` is a read-only mirror that
    applies the sovereignty gate (an unacknowledged EXTERNAL composition-block reads
    back as ``warn``), so the client renders what is actually enforced. The view
    enforces that only ``role >= Role.OWNER`` may set a composition rule to BLOCK.
    """

    levels = serializers.DictField(child=serializers.CharField(), required=False)
    # Named `policy_source` (not `source`) to avoid shadowing DRF's reserved
    # ``Field.source`` attribute; mapped to the model's ``source`` column.
    policy_source = serializers.CharField(source="source", read_only=True)
    source_label = serializers.CharField(read_only=True)
    acknowledged_by_team = serializers.BooleanField(required=False)
    effective_levels = serializers.SerializerMethodField()
    server_version = serializers.IntegerField(read_only=True)

    def validate_levels(self, value: dict[str, Any]) -> dict[str, Any]:
        from trueppm_api.apps.projects.models import GuardrailLevel, GuardrailRule

        valid_rules = {r.value for r in GuardrailRule}
        valid_levels = {lvl.value for lvl in GuardrailLevel}
        for rule, level in value.items():
            if rule not in valid_rules:
                raise serializers.ValidationError(f"Unknown guardrail rule: {rule!r}.")
            if level not in valid_levels:
                raise serializers.ValidationError(
                    f"Invalid level {level!r} for {rule!r} (expected warn|block)."
                )
        return value

    def get_effective_levels(self, obj: Any) -> dict[str, str]:
        from trueppm_api.apps.projects.models import GuardrailRule

        return {rule.value: obj.effective_level(rule.value) for rule in GuardrailRule}


def _load_project_tasks_and_children_map(
    project_id: Any,
) -> tuple[list[str], dict[str, list[str]]]:
    """Load task IDs and the WBS children-map for a project in one query.

    Returns ``(task_ids, children_map)`` where ``task_ids`` is every non-deleted
    task in the project (string UUIDs) and ``children_map`` is the
    ``{parent_task_id: [child_id, ...]}`` mapping derived from ``wbs_path``.
    Combined into one helper because every cycle-check call needs both, and we
    want a single bulk query rather than two scans of the task table.
    """
    rows = list(
        Task.objects.filter(project_id=project_id, is_deleted=False).values("id", "wbs_path")
    )
    task_ids: list[str] = [str(r["id"]) for r in rows]
    path_to_id: dict[str, str] = {}
    for r in rows:
        wbs = r["wbs_path"]
        if wbs:
            path_to_id[str(wbs)] = str(r["id"])
    children_map: dict[str, list[str]] = {}
    for r in rows:
        wbs = r["wbs_path"]
        if not wbs:
            continue
        parent_path, _, _ = str(wbs).rpartition(".")
        if not parent_path:
            continue
        parent_id = path_to_id.get(parent_path)
        if parent_id:
            children_map.setdefault(parent_id, []).append(str(r["id"]))
    return task_ids, children_map


def _load_program_tasks_and_children_map(
    project_ids: list[Any],
) -> tuple[list[str], dict[str, list[str]]]:
    """Program-scoped twin of :func:`_load_project_tasks_and_children_map`.

    Loads every non-deleted task across all ``project_ids`` (the member projects
    of one program) so cycle detection can run over the *merged* graph required
    by a cross-project dependency edge (ADR-0120 D1). Task IDs are globally
    unique UUIDs, so the returned ``children_map`` keys never collide across
    projects — but ``wbs_path`` strings are only unique *within* a project, so
    parent resolution is scoped per project to avoid a path in project A
    accidentally adopting a child in project B.
    """
    rows = list(
        Task.objects.filter(project_id__in=project_ids, is_deleted=False).values(
            "id", "project_id", "wbs_path"
        )
    )
    task_ids: list[str] = [str(r["id"]) for r in rows]
    # Key path→id by (project_id, wbs_path) so identical paths in sibling
    # projects stay distinct.
    path_to_id: dict[tuple[str, str], str] = {}
    for r in rows:
        wbs = r["wbs_path"]
        if wbs:
            path_to_id[(str(r["project_id"]), str(wbs))] = str(r["id"])
    children_map: dict[str, list[str]] = {}
    for r in rows:
        wbs = r["wbs_path"]
        if not wbs:
            continue
        parent_path, _, _ = str(wbs).rpartition(".")
        if not parent_path:
            continue
        parent_id = path_to_id.get((str(r["project_id"]), parent_path))
        if parent_id:
            children_map.setdefault(parent_id, []).append(str(r["id"]))
    return task_ids, children_map


def _live_links_from(task_ids: list[str], *, exclude_pk: Any = None) -> list[TypedEdge]:
    """The live links leaving ``task_ids``, typed, optionally less the row being edited.

    Scoped on the predecessor's foreign key, which hits its index directly rather than
    joining through the task's project.
    """
    links = Dependency.objects.filter(
        is_deleted=False, predecessor_id__in=[uuid.UUID(t) for t in task_ids]
    )
    if exclude_pk is not None:
        links = links.exclude(pk=exclude_pk)
    return [
        (str(p), str(s), t, lag)
        for p, s, t, lag in links.values_list("predecessor_id", "successor_id", "dep_type", "lag")
    ]


def _has_cross_project_link(project_id: Any) -> bool:
    """Whether a live link joins a task of this project to a task of another one."""
    from django.db.models import F, Q

    return (
        Dependency.live.filter(
            Q(predecessor__project_id=project_id) | Q(successor__project_id=project_id)
        )
        .exclude(predecessor__project_id=F("successor__project_id"))
        .exists()
    )


class TaskRecurrenceRuleSerializer(serializers.ModelSerializer[TaskRecurrenceRule]):
    """Read/write serializer for a task's recurrence rule (ADR-0090).

    One rule per task. The ``task`` FK is settable on create and immutable
    thereafter — a rule cannot be repointed to another task. ``occurrence_count``
    exposes how many occurrences have been materialized so the #738 setup panel can
    show series progress; ``generated_through`` is the internal generation cursor and
    is read-only.
    """

    # Explicit queryset excludes soft-deleted tasks so a rule cannot anchor to a
    # tombstoned template.
    task = serializers.PrimaryKeyRelatedField(queryset=Task.objects.filter(is_deleted=False))
    occurrence_count = serializers.SerializerMethodField()

    class Meta:
        model = TaskRecurrenceRule
        fields = [
            "id",
            "server_version",
            "task",
            "frequency",
            "interval",
            "weekdays",
            "day_of_month",
            "time_of_day",
            "timezone",
            "end_type",
            "end_date",
            "end_count",
            "inherit_assignee",
            "inherit_subtasks",
            "inherit_attachments",
            "inherit_morning_notification",
            "generated_through",
            "occurrence_count",
        ]
        read_only_fields = ["id", "server_version", "generated_through", "occurrence_count"]

    def get_occurrence_count(self, obj: TaskRecurrenceRule) -> int:
        """Count of materialized (non-deleted) occurrences generated so far.

        Prefers the ``_occurrence_count`` annotation set by the viewset's get_queryset
        (avoids a COUNT-per-row N+1 on list); falls back to a live count so the
        serializer stays correct when used outside that queryset.
        """
        cached = getattr(obj, "_occurrence_count", None)
        if cached is not None:
            return int(cached)
        return obj.occurrences.filter(is_deleted=False).count()

    def validate_task(self, value: Task) -> Task:
        # The rule is anchored to one template task for life — reject repointing.
        if self.instance is not None and value != self.instance.task:
            raise serializers.ValidationError("task cannot be changed after creation.")
        if (
            self.instance is None
            and TaskRecurrenceRule.objects.filter(task=value, is_deleted=False).exists()
        ):
            # ``task`` is a OneToOneField, so a second INSERT would hit the unique
            # index and surface as a 500; refuse it as a handled 400 instead.
            raise serializers.ValidationError("This task already has a recurrence rule.")
        return value

    def create(self, validated_data: dict[str, Any]) -> TaskRecurrenceRule:
        """Create the rule, reviving the task's tombstoned rule if one exists.

        ``task`` is a OneToOneField, so its unique index is unconditional and a
        soft-deleted rule still occupies the key: a plain INSERT after a delete
        raised ``IntegrityError`` (a 500, #5174). The field stays one-to-one rather
        than becoming a live-only partial constraint (as #4901 did for
        ``Dependency``) because that would turn ``task.recurrence`` into a
        multi-valued manager and change every reverse-accessor consumer. Reviving
        keeps one row per template for life, and ``restore()`` re-publishes it to the
        sync pull as a live row (clearing the tombstone), so offline clients see the
        new rule rather than a tombstone plus an unrelated insert.

        The revived row is a new series. The deleted series' occurrences, live or
        tombstoned, are detached first and stay as ordinary tasks: they still point at
        this pk, and every series computation keys on that link (the AFTER_N budget,
        the per-date skip, ``occurrence_count``), so left linked the new rule would
        count the old series as its own and could generate nothing.
        """
        tombstone = (
            TaskRecurrenceRule.objects.select_for_update()
            .filter(task=validated_data["task"], is_deleted=True)
            .first()
        )
        if tombstone is None:
            return super().create(validated_data)
        # Every request-settable column the body omitted goes back to its default, or
        # None for a nullable column with no default (``day_of_month``, ``end_date``,
        # ``end_count``, ``generated_through``): filtering on ``has_default()`` alone
        # left those carrying the deleted rule's values, which a later PATCH would then
        # validate against instead of rejecting as missing.
        defaults = {
            f.name: f.get_default()
            for f in TaskRecurrenceRule._meta.concrete_fields
            if f.name
            not in {
                "id",
                "task",
                "is_deleted",
                "server_version",
                "sync_seq",
                "deleted_version",
                "deleted_at",
            }
        }
        for name, value in {**defaults, **validated_data}.items():
            setattr(tombstone, name, value)
        # A revived rule starts a new series: the old generation cursor would skip
        # the horizon the new schedule needs to materialize, and the old occurrences
        # would be counted as the new series'. The detach runs in the caller's
        # transaction, under the tombstone's row lock, so it commits with the revive.
        from trueppm_api.apps.sync.tasks import detach_recurrence_occurrences

        detach_recurrence_occurrences(validated_data["task"].project_id, [tombstone.pk])
        tombstone.generated_through = None
        tombstone.restore()
        return tombstone

    def validate_timezone(self, value: str) -> str:
        # Reject unknown IANA zones at write time so a bad value can't silently break
        # occurrence timing / the future morning-notification slot at generation time.
        from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError, OSError) as exc:
            raise serializers.ValidationError(_UNKNOWN_TIMEZONE_MSG) from exc
        return value

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # Delegate the conditional-field invariants (weekly⇒weekday, monthly⇒dom,
        # end-type⇒date/count) to the model's clean() so the rules live in one place.
        if self.instance is not None:
            candidate = self.instance
            for key, val in attrs.items():
                setattr(candidate, key, val)
        else:
            candidate = TaskRecurrenceRule(**attrs)
        try:
            candidate.clean()
        except DjangoValidationError as exc:
            raise serializers.ValidationError(serializers.as_serializer_error(exc)) from exc
        return attrs


class ExternalTaskCardSerializer(serializers.Serializer[Any]):
    """Minimal, read-only visibility card for a task across a project boundary (ADR-0120 D5).

    Carries only non-sensitive *scheduling* facts — id, title, the owning
    project, a milestone flag, the CPM early dates, and the criticality flag. It
    deliberately omits description, assignee, points, status, and comments so a
    user blocked by a task in a project they cannot otherwise access gets a
    human-readable "what is blocking me" answer (never "blocked by [redacted]")
    without leaking team-private data. Surfaced wherever a cross-project
    dependency is serialized; an MCP client gets the same fact (API-first).
    """

    id = serializers.UUIDField(read_only=True)
    title = serializers.CharField(source="name", read_only=True)
    hex_id = serializers.CharField(source="short_id", read_only=True)
    project_id = serializers.UUIDField(read_only=True)
    project_name = serializers.CharField(source="project.name", read_only=True)
    is_milestone = serializers.BooleanField(read_only=True)
    # help_text spelled out rather than inherited: this is a plain Serializer, not a
    # ModelSerializer, so it does not pick up Task's field-level help_text — and the
    # ADR-1152 null contract is exactly what a cross-boundary reader needs, since a
    # blocking task that has left the schedulable set is the case this card exists for.
    early_start = serializers.DateField(
        read_only=True, allow_null=True, help_text=CPM_OUTPUT_HELP.format(what="CPM early start")
    )
    early_finish = serializers.DateField(
        read_only=True, allow_null=True, help_text=CPM_OUTPUT_HELP.format(what="CPM early finish")
    )
    is_critical = serializers.BooleanField(
        read_only=True,
        allow_null=True,
        help_text=CPM_OUTPUT_HELP.format(what="Critical-path membership"),
    )
    # #4079: which edge of its early_start day a milestone sits on. Carried on the
    # card because it discloses nothing beyond the date the card already shows.
    milestone_at_day_end = serializers.BooleanField(
        read_only=True,
        help_text=(
            "True when a milestone sits at the END of its early_start day (it follows "
            "work); False for every other task and for a floor-held milestone."
        ),
    )


class CrossProjectSlipConflictSerializer(serializers.ModelSerializer[CrossProjectSlipConflict]):
    """Read-only view of a cross-project sprint-boundary slip conflict (ADR-0120 D4).

    The downstream team's "what is threatening my sprint and why" answer in one
    round trip: the threatened task, the sprint it overran, the program-true
    ``pushed_to`` date, and the upstream cross-project task that caused it. The
    upstream predecessor is exposed as the minimal D5 ``ExternalTaskCard`` shape
    (name + project only) so the conflict reads even when the requester cannot open
    the upstream project — never "blocked by [redacted]", never team-private data.
    All fields are read-only; the only mutation is the ``acknowledge`` action.
    """

    sprint_name = serializers.CharField(source="sprint.name", read_only=True)
    sprint_finish_date = serializers.DateField(source="sprint.finish_date", read_only=True)
    project_id = serializers.UUIDField(source="task.project_id", read_only=True)
    task_name = serializers.CharField(source="task.name", read_only=True)
    task_hex_id = serializers.CharField(source="task.short_id", read_only=True)
    upstream_task = serializers.SerializerMethodField()
    acknowledged_by_name = serializers.SerializerMethodField()
    is_open = serializers.BooleanField(read_only=True)

    class Meta:
        model = CrossProjectSlipConflict
        fields = [
            "id",
            "sprint",
            "sprint_name",
            "sprint_finish_date",
            "task",
            "task_name",
            "task_hex_id",
            "project_id",
            "dependency",
            "upstream_task",
            "pushed_to",
            "detected_at",
            "re_slip_count",
            "resolution",
            "resolved_at",
            "acknowledged_by",
            "acknowledged_by_name",
            "acknowledged_at",
            "is_open",
        ]
        read_only_fields = fields

    @extend_schema_field(ExternalTaskCardSerializer(allow_null=True))
    def get_upstream_task(self, obj: CrossProjectSlipConflict) -> dict[str, Any] | None:
        """The cross-edge predecessor as the D5 ExternalTaskCard, or ``None`` if the
        edge was deleted (the conflict auto-resolves on the next pass).

        Carries the same bounded, non-sensitive scheduling facts as
        :class:`ExternalTaskCardSerializer` — title + project + program-true CPM
        dates — so the downstream SM sees *when* the upstream task finishes (the
        cause of the slip), never its description/assignee/status/points.
        """
        dep = obj.dependency
        if dep is None:
            return None
        pred = dep.predecessor
        return {
            "id": str(pred.id),
            "title": pred.name,
            "hex_id": pred.short_id,
            "project_id": str(pred.project_id),
            "project_name": pred.project.name if pred.project_id else "",
            "is_milestone": pred.is_milestone,
            "early_start": pred.early_start.isoformat() if pred.early_start else None,
            "early_finish": pred.early_finish.isoformat() if pred.early_finish else None,
            "is_critical": pred.is_critical,
        }

    def get_acknowledged_by_name(self, obj: CrossProjectSlipConflict) -> str | None:
        user = obj.acknowledged_by
        if user is None:
            return None
        return user.get_full_name() or user.get_username()


class DependencySerializer(serializers.ModelSerializer[Dependency]):
    """Read/write serializer for task dependencies (FS/SS/FF/SF links with optional lag).

    Edges may connect tasks in the **same project** or in two projects of the
    **same Program** (ADR-0120 D1). Cross-*program* edges are still rejected — the
    Enterprise boundary (ADR-0070) is unchanged. A cross-project edge whose
    successor sits in a project the creator cannot schedule is created
    ``pending_acceptance=True`` and is inert until the downstream team accepts it
    (D2 consent gate). Edges that would close a cycle on the expanded leaf graph
    — built over the **program** when the edge is cross-project — are rejected at
    create/update time with a structured 400 ``{"detail": "cyclic_dependency",
    "cycle": [...]}`` so the frontend can surface the offending path; see ADR-0055.
    Only the two linked tasks and tasks in projects the caller is a member of are
    named on that path; any other node is returned with a blank ``id``, ``name``
    and ``hex_id`` (and ``""`` in ``offending``) so the refusal never discloses a
    task the caller cannot read.
    """

    # Explicit querysets exclude soft-deleted tasks so a caller cannot anchor
    # a new live edge to a tombstoned row — which would corrupt the CPM graph
    # and produce sync conflicts on the orphaned FK.
    predecessor = serializers.PrimaryKeyRelatedField(
        queryset=Task.objects.filter(is_deleted=False),
    )
    successor = serializers.PrimaryKeyRelatedField(
        queryset=Task.objects.filter(is_deleted=False),
    )
    # ``allow_null`` so the schema advertises the null emitted while the edge is
    # still pending acceptance (accepted_by FK is null until accepted) (#2127).
    accepted_by: serializers.PrimaryKeyRelatedField[Any] = serializers.PrimaryKeyRelatedField(
        read_only=True, allow_null=True
    )
    predecessor_card = serializers.SerializerMethodField()
    successor_card = serializers.SerializerMethodField()
    # Both ends named the way a person cites them (``PLAT-T-10``, ADR-1237), so a
    # dependency row (and the MCP ``list_dependencies`` tool that passes it through)
    # can be quoted without a UUID. Same disclosure class as the card's
    # ``project_name`` + ``hex_id``, so it is no wider for a cross-project edge.
    predecessor_qualified_id = serializers.SerializerMethodField()
    successor_qualified_id = serializers.SerializerMethodField()

    # Consent decision resolved in validate() for a cross-project create, re-point
    # or change of terms, applied by the viewset's perform_create/perform_update.
    # ``None`` for same-project edges and for writes that leave the edge as it was.
    _consent: dict[str, Any] | None = None

    class Meta:
        model = Dependency
        fields = [
            "id",
            "predecessor",
            "successor",
            "dep_type",
            "lag",
            "pending_acceptance",
            "accepted_by",
            "accepted_at",
            "is_driving",
            "predecessor_card",
            "successor_card",
            "predecessor_qualified_id",
            "successor_qualified_id",
        ]
        # is_driving is a CPM output written by the recompute task (#2095) — clients
        # read it to weight the link but never set it.
        read_only_fields = [
            "id",
            "pending_acceptance",
            "accepted_by",
            "accepted_at",
            "is_driving",
        ]

    def get_predecessor_qualified_id(self, obj: Dependency) -> str:
        """How a person cites the predecessor, project key first (``PLAT-T-10``)."""
        return format_qualified_task_ref(obj.predecessor)

    def get_successor_qualified_id(self, obj: Dependency) -> str:
        """How a person cites the successor, project key first (``PLAT-T-10``)."""
        return format_qualified_task_ref(obj.successor)

    @extend_schema_field(ExternalTaskCardSerializer(allow_null=True))
    def get_predecessor_card(self, obj: Dependency) -> dict[str, Any] | None:
        return self._card_for(obj, obj.predecessor)

    @extend_schema_field(ExternalTaskCardSerializer(allow_null=True))
    def get_successor_card(self, obj: Dependency) -> dict[str, Any] | None:
        return self._card_for(obj, obj.successor)

    def _card_for(self, dep: Dependency, task: Task) -> dict[str, Any] | None:
        """Return the D5 minimal card for ``task`` — only on a cross-project edge.

        Same-project dependencies carry no card: the client already holds the
        counterpart task, so emitting it would only bloat the (hot) dependency
        list payload. The card is populated for both endpoints of a cross-project
        edge so a reader on either side can name the counterpart they may not be
        able to open.
        """
        if dep.predecessor.project_id == dep.successor.project_id:
            return None
        return dict(ExternalTaskCardSerializer(task).data)

    def _edge_endpoints(self, attrs: dict[str, Any]) -> tuple[Task | None, Task | None]:
        """Resolve both endpoints, falling back to the instance on a partial update."""
        predecessor = attrs.get("predecessor") or (
            self.instance.predecessor if self.instance else None
        )
        successor = attrs.get("successor") or (self.instance.successor if self.instance else None)
        return predecessor, successor

    def _authorize_same_project_edge(
        self, predecessor: Task | None, successor: Task | None
    ) -> None:
        """Check Scheduler+ (and not-archived) on both endpoints of a same-project edge.

        The object-permission check runs for *both* endpoints before any
        branching, so a non-member submitting a foreign UUID always gets 403
        regardless of whether the two UUIDs share a project — preventing
        membership inference from the error code (ADR-0055 / #359 hardening).

        Checks ``IsProjectScheduler``/``IsProjectNotArchived`` directly against
        ``request`` rather than through ``view.check_object_permissions`` (#4011).
        Both classes' ``has_object_permission`` only dereference ``request`` and
        the object — never ``view`` — so this is equivalent for a real DRF
        request and, unlike the old ``view``-gated call, also runs for a caller
        that supplies a ``request`` with no ``view`` in context. That is exactly
        the bulk-endpoint shape: ``POST /tasks/bulk/`` builds this serializer
        with ``request`` but no ``view``, and the previous "return if either is
        missing" no-op skipped authorization entirely for a same-project edge
        submitted through it — letting a caller with Scheduler+ on ONE project
        author dependency edges inside a different, foreign project they are
        not a member of. A fully request-less construction (no caller identity
        at all — internal/test-only serializer use) still no-ops: there is no
        identity to authorize against.
        """
        from rest_framework.exceptions import PermissionDenied

        from trueppm_api.apps.access.permissions import IsProjectNotArchived, IsProjectScheduler

        request = self.context.get("request")
        if request is None:
            return
        # Neither class's has_object_permission dereferences `view` — verified
        # above — so a `None` stand-in is safe at runtime; the cast only
        # satisfies the (real DRF view) parameter type.
        no_view = cast("APIView", None)
        is_scheduler = IsProjectScheduler()
        not_archived = IsProjectNotArchived()
        for task in (predecessor, successor):
            if task is None:
                continue
            if not is_scheduler.has_object_permission(request, no_view, task):
                raise PermissionDenied(is_scheduler.message)
            if not not_archived.has_object_permission(request, no_view, task):
                raise PermissionDenied(not_archived.message)

    def _endpoints_repointed(self, predecessor: Task, successor: Task) -> bool:
        """Whether this write creates or moves the edge, rather than editing it.

        A create, or an *update* that repoints an endpoint into a (new)
        cross-project relationship, runs the full consent resolution — repointing
        is itself a scope-injection vector and must re-earn downstream consent. An
        update that keeps both endpoints is handled by :meth:`_terms_changed`.
        """
        return self.instance is None or (
            predecessor.pk != self.instance.predecessor_id
            or successor.pk != self.instance.successor_id
        )

    def _terms_changed(self, attrs: dict[str, Any]) -> bool:
        """Whether an update changes the stored edge's ``lag`` or ``dep_type``.

        Downstream consent is given to an edge *on specific terms*, so changing
        either must earn it again; otherwise an accepted edge could be turned into
        a different constraint without the successor's team (ADR-0120 D2).
        Re-sending the stored values (a PUT, or an idempotent PATCH) changes
        nothing and leaves the acceptance state alone.
        """
        return self.instance is not None and any(
            field in attrs and attrs[field] != getattr(self.instance, field)
            for field in ("lag", "dep_type")
        )

    def _refuse_archived_successor(self) -> None:
        """Refuse any update of a cross-project edge whose successor is archived.

        The viewset's object permissions resolve a dependency to its
        *predecessor's* project, so ``IsProjectNotArchived`` never sees the other
        end. Checked against the **stored** successor: re-pointing an edge away
        from an archived project changes that project's schedule too.
        """
        from rest_framework.exceptions import PermissionDenied

        from trueppm_api.apps.access.permissions import IsProjectNotArchived, _is_project_archived

        request = self.context.get("request")
        instance = self.instance
        if request is None or not isinstance(instance, Dependency):
            return
        succ_proj = instance.successor.project_id
        if instance.predecessor.project_id == succ_proj:
            return
        if _is_project_archived(request, succ_proj):
            raise PermissionDenied(IsProjectNotArchived.message)

    @staticmethod
    def _consent_for_successor(request: Any, successor_role: int | None) -> dict[str, Any]:
        """Classify consent from the caller's role on the successor's project (C2).

        Scheduler+ there means the caller is the consenting team; anyone else
        leaves the edge pending until that team accepts it. ``previously_accepted`` is
        cleared either way: these are the terms of a new or re-pointed edge.
        """
        if successor_role is not None and successor_role >= Role.SCHEDULER:
            return {
                "pending_acceptance": False,
                "accepted_by": request.user,
                "accepted_at": timezone.now(),
                "previously_accepted": False,
            }
        return {
            "pending_acceptance": True,
            "accepted_by": None,
            "accepted_at": None,
            "previously_accepted": False,
        }

    def _resolve_edit_consent(self, successor: Task) -> dict[str, Any]:
        """Re-run downstream consent for a change of terms on a cross-project edge.

        Applies the create path's accept-or-pending rule. The create path's
        eligibility checks are not repeated: the edge already exists and the
        viewset has already required Scheduler+ on its predecessor.

        Reached only for an edge that is accepted now, so one that goes back to pending
        is marked ``previously_accepted``: the program's "block" slip policy never
        applies to an existing link, and accepting it again must stay possible while
        its predecessor is late (ADR-1738).
        """
        from trueppm_api.apps.access.permissions import effective_project_role

        request = self.context.get("request")
        if request is None:
            # No identity to grant consent with — refuse rather than keep it.
            raise serializers.ValidationError(
                "Cross-project dependencies can only be edited through the API."
            )
        consent = self._consent_for_successor(
            request, effective_project_role(request, successor.project_id)
        )
        return {**consent, "previously_accepted": consent["pending_acceptance"]}

    def _validate_span_with_lag(self, attrs: dict[str, Any], predecessor: Task) -> None:
        """Cumulative project-span guard (#1862).

        A same-project edge's lag adds to the project's total span, which the CPM
        engine caps at ``MAX_PROJECT_SPAN_DAYS``. Validate the projected sum at the
        write boundary so an oversized lag fails here rather than breaking every
        later recalculate. Cross-project edges are scheduled in the program graph,
        not one project's span, so they are left to that path.
        """
        from django.core.exceptions import ValidationError as DjangoValidationError

        effective_lag = attrs.get("lag", self.instance.lag if self.instance is not None else 0)
        batch = self._batch_graph(predecessor)
        try:
            if batch is not None:
                refuse_oversized_span(batch.span_days(predecessor.project_id) + abs(effective_lag))
                return
            validate_project_span(
                predecessor.project_id,
                exclude_dependency_pk=self.instance.pk if self.instance is not None else None,
                added_lag_days=effective_lag,
            )
        except DjangoValidationError as exc:
            raise serializers.ValidationError({"lag": exc.messages}) from exc

    def _batch_graph(self, *endpoints: Task) -> DependencyBatchGraph | None:
        """The graph a bulk write loaded for its links, when it covers ``endpoints``.

        ``None`` for the single-link endpoint, which reads the database, and for a link
        whose endpoints the batch did not lock before it loaded anything.
        """
        batch: DependencyBatchGraph | None = self.context.get("dependency_batch")
        if batch is None or self.instance is not None:
            return None
        return batch if batch.covers(*(t.pk for t in endpoints)) else None

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        predecessor, successor = self._edge_endpoints(attrs)
        cross_project = bool(
            predecessor and successor and predecessor.project_id != successor.project_id
        )

        self._refuse_archived_successor()

        if not cross_project:
            self._authorize_same_project_edge(predecessor, successor)
        elif predecessor and successor:
            # Cross-project edge within one program (ADR-0120 D1/D2). The consent
            # state is recorded on the serializer for perform_create /
            # perform_update to persist. A new or re-pointed edge is also
            # authorized and checked for the cross-PROGRAM boundary.
            if self._endpoints_repointed(predecessor, successor):
                self._consent = self._resolve_cross_project_consent(
                    self.context.get("request"), predecessor, successor
                )
            elif self._terms_changed(attrs) and not getattr(
                self.instance, "pending_acceptance", False
            ):
                # A lag/dep_type edit never accepts a pending edge (ADR-0120 D2).
                # Re-pointing an endpoint is different: it re-runs consent like
                # a create (the branch above).
                self._consent = self._resolve_edit_consent(successor)

        if predecessor and successor:
            self._check_no_cycle(predecessor, successor, attrs)
            self._check_no_live_duplicate(predecessor, successor, attrs)
            if not cross_project:
                self._validate_span_with_lag(attrs, predecessor)
            elif self._endpoints_repointed(predecessor, successor):
                # The program's "block" slip policy (ADR-1738). Last, so only a caller
                # already authorized on both ends can be told the predecessor is late.
                # A lag or type edit is not a new link and is never refused here.
                from trueppm_api.apps.projects.cross_project_slip import (
                    refuse_slipping_predecessor,
                )

                refuse_slipping_predecessor(predecessor, successor)
        return attrs

    def _check_no_live_duplicate(
        self, predecessor: Task, successor: Task, attrs: dict[str, Any]
    ) -> None:
        """Refuse a second live edge on the same (predecessor, successor, dep_type).

        DRF cannot do this: ``unique_dependency`` is conditional on
        ``is_deleted=False`` so that a deleted edge can be re-added (#4901), and DRF
        skips a conditional constraint whose condition field is not a serializer
        field. Without this check the duplicate reaches the database as a 500.

        Runs after :meth:`_check_no_cycle`, which row-locks both endpoints, so two
        concurrent creates of one edge serialize and the second sees the first.
        """
        dep_type = attrs.get("dep_type") or (self.instance.dep_type if self.instance else "FS")
        twins = Dependency.live.filter(
            predecessor_id=predecessor.pk, successor_id=successor.pk, dep_type=dep_type
        )
        if self.instance is not None:
            twins = twins.exclude(pk=self.instance.pk)
        if twins.exists():
            raise serializers.ValidationError(
                {
                    "non_field_errors": [
                        f"A {dep_type} dependency already links these two tasks. "
                        "Edit that dependency instead."
                    ]
                }
            )

    def _resolve_cross_project_consent(
        self, request: Any, predecessor: Task, successor: Task
    ) -> dict[str, Any]:
        """Authorize a same-program cross-project edge and classify consent (ADR-0120 D2).

        Returns ``{pending_acceptance, accepted_by, accepted_at, previously_accepted}``
        for the viewset to apply on save. Raises a 400 for cross-*program* edges
        (Enterprise boundary) and a 403 when the caller lacks the required read
        access or schedule authority.

        Consent follows C2: the **successor** is the side a cross-project edge
        newly constrains (the scope-injection vector), so the edge auto-accepts
        only when the creator already holds Scheduler+ on the successor's
        project; otherwise it is created pending and the downstream team accepts
        it explicitly. The predecessor is never scope-injected (it does not wait
        on the successor), so upstream consent is not required.
        """
        from rest_framework.exceptions import PermissionDenied

        from trueppm_api.apps.access.permissions import (
            _is_project_archived,
            effective_program_role,
            effective_project_role,
        )

        if request is None:
            # No request context (e.g. an internal/scripted call) — refuse rather
            # than guess authority. The API path always supplies a request.
            raise serializers.ValidationError(
                "Cross-project dependencies can only be created through the API."
            )

        pred_proj = predecessor.project_id
        succ_proj = successor.project_id

        # One query for both projects' program FKs — avoids lazy-loading
        # task.project per endpoint on a write path (perf).
        program_by_project: dict[Any, Any] = dict(
            Project.objects.filter(id__in={pred_proj, succ_proj}).values_list("id", "program_id")
        )
        pred_program = program_by_project.get(pred_proj)
        succ_program = program_by_project.get(succ_proj)

        pred_role = effective_project_role(request, pred_proj)
        succ_role = effective_project_role(request, succ_proj)

        # D5 read-access widening — a member of the task's project, or of the
        # task's program, may reference it. Checked FIRST (before the
        # cross-PROGRAM 400 below) so a non-member submitting a foreign UUID
        # always gets 403 and cannot infer the project/program pairing from the
        # error code — the #359 ordering, now program-aware.
        def _can_read(project_role: int | None, program_id: Any) -> bool:
            if project_role is not None:
                return True
            return bool(program_id) and effective_program_role(request, program_id) is not None

        if not _can_read(pred_role, pred_program) or not _can_read(succ_role, succ_program):
            raise PermissionDenied(
                "You need access to both the predecessor and successor projects "
                "(or to their shared program) to link them."
            )

        # Cross-PROGRAM (or program-less) edges stay rejected: portfolio
        # coordination is Enterprise (ADR-0070), and a null program has no shared
        # scope to cycle-check or schedule against.
        if not pred_program or not succ_program or pred_program != succ_program:
            raise serializers.ValidationError(
                "Predecessor and successor must belong to the same project, "
                "or to two projects of the same program."
            )

        pred_sched = pred_role is not None and pred_role >= Role.SCHEDULER
        succ_sched = succ_role is not None and succ_role >= Role.SCHEDULER

        # Must hold schedule authority on at least one endpoint to propose an edge.
        if not (pred_sched or succ_sched):
            raise PermissionDenied(
                "You need at least Resource Manager role on one endpoint project "
                "to create a cross-project dependency."
            )

        # Archived projects are read-only (#530) — mirror IsProjectNotArchived,
        # which the cross-project create path otherwise skips (it does not run the
        # single-project object-permission check).
        if _is_project_archived(request, pred_proj) or _is_project_archived(request, succ_proj):
            raise PermissionDenied("Cannot link a dependency on an archived project.")

        return self._consent_for_successor(request, succ_role)

    def _check_no_cycle(
        self, predecessor: Task, successor: Task, attrs: dict[str, Any] | None = None
    ) -> None:
        """Reject the proposed edge if it would close a logical cycle.

        Builds the project's existing dep graph (excluding the current row on
        update), appends the proposed edge, expands summary→leaf edges, and
        runs cycle detection. On a hit, raises a structured ValidationError
        with the cycle path resolved to ``{id, name, hex_id}`` objects so the
        client can render task names without an extra round trip. A node in a
        project the caller cannot read is withheld as an all-blank placeholder
        (#4588).
        """
        # Self-loop short-circuits the full graph check — find_cycle would catch
        # it but doing it here saves a DB roundtrip for the common typo case.
        if predecessor.id == successor.id:
            self._raise_cycle_error([predecessor, predecessor])
            return

        # A bulk write has locked its endpoints and loaded the graph under those locks.
        batch = self._batch_graph(predecessor, successor)
        if batch is not None:
            self._check_in_batch(batch, predecessor, successor, attrs or {})
            return
        self._lock_endpoints_before_graph_check(predecessor, successor)

        existing_rows, children_map = self._scope_graph(predecessor, successor)

        # One fetch serves both checks: cycle detection reads the pairs, the
        # type-collision check reads the type and lag too.
        #
        # Sorted so the edge list handed to the engine does not depend on the
        # unordered DB row order. The reported cycle and where its path begins
        # do not rely on this: find_cycle is independent of edge order.
        edges: list[tuple[str, str]] = sorted((p, s) for p, s, _t, _lag in existing_rows)
        edges.append((str(predecessor.id), str(successor.id)))

        try:
            cycle_ids = find_cycle(edges, children_map=children_map).cycle
            if cycle_ids is None and predecessor.project_id == successor.project_id:
                # A same-project link can close a loop that runs through another project
                # of the program (#5046), so one in a linked project is also checked
                # against the merged graph.
                program = self._program_graph(predecessor.project_id)
                if program is not None:
                    existing_rows, children_map = program
                    cycle_ids = self._new_cycle(existing_rows, children_map, predecessor, successor)
        except InvalidScheduleInput as exc:
            # The scheduler caps how far a summary→summary dependency may fan out
            # to leaf level before cycle detection (trueppm_scheduler #357). A
            # graph dense enough to trip that cap can't be validated cheaply, so
            # surface the engine's actionable message as a 400 rather than letting
            # it become an opaque 500. This is a pathological-structure guard, not
            # the cycle path, so it uses a plain ValidationError (not the
            # structured CycleDetectedError the frontend renders as a cycle toast).
            # codeql[py/stack-trace-exposure] -- intentional user-facing validation message
            raise serializers.ValidationError(str(exc)) from exc
        if cycle_ids is None:
            self._check_no_type_collision(
                predecessor, successor, attrs or {}, children_map, existing_rows
            )
            return
        self._refuse_cycle(predecessor, successor, cycle_ids, children_map)

    def _check_in_batch(
        self,
        batch: DependencyBatchGraph,
        predecessor: Task,
        successor: Task,
        attrs: dict[str, Any],
    ) -> None:
        """:meth:`_check_no_cycle` against the graph a bulk write shares between its links."""
        from trueppm_api.apps.projects.dependency_batch import CircularLink

        try:
            refused = batch.judge(self._proposed_edge(predecessor, successor, attrs))
        except InvalidScheduleInput as exc:
            # codeql[py/stack-trace-exposure] -- intentional user-facing validation message
            raise serializers.ValidationError(str(exc)) from exc
        if refused is None:
            return
        if isinstance(refused, CircularLink):
            self._refuse_cycle(predecessor, successor, refused.path, refused.children_map)
        else:
            self._check_no_type_collision(
                predecessor, successor, attrs, refused.children_map, refused.links
            )

    def _refuse_cycle(
        self,
        predecessor: Task,
        successor: Task,
        cycle_ids: list[str],
        children_map: dict[str, list[str]],
    ) -> None:
        """Raise the structured cycle refusal, naming only tasks the caller may read."""
        # Resolve to rich objects so the toast can render task names without
        # racing the frontend's task cache (a freshly created task may not be
        # there yet); see ADR-0055 §7.
        # Resolve by id only — the cycle path may span member projects when the
        # proposed edge is cross-project, so a single-project filter would drop
        # the foreign nodes from the rendered path.
        tasks_by_id = {
            str(t.id): t
            for t in Task.objects.filter(id__in=set(cycle_ids)).only(
                "id", "name", "short_id", "project_id"
            )
        }
        # Detection needs the whole program graph, but the caller may read only
        # the two tasks they linked plus tasks in projects they are a member of
        # (#4588) — label nothing else, or the refusal discloses task titles from
        # a third project, or from an endpoint project reached by program role.
        readable = _cycle_readable_project_ids(
            self.context.get("request"), {t.project_id for t in tasks_by_id.values()}
        )
        endpoint_ids = {predecessor.id, successor.id}

        def _labeled(node_id: str) -> bool:
            t = tasks_by_id.get(node_id)
            return t is not None and (t.id in endpoint_ids or t.project_id in readable)

        def _with_descendants(root: str) -> set[str]:
            found = {root}
            stack = [root]
            while stack:
                for child in children_map.get(stack.pop(), []):
                    if child not in found:
                        found.add(child)
                        stack.append(child)
            return found

        # The engine returns a closed path ``[n0, ..., nk, n0]`` that may start at
        # any node on the cycle. Rotate it so it starts (and ends) at a stable,
        # preferably labeled node, so a redacted interior node is never blanked
        # twice and the path is the same across requests. Preference: the
        # predecessor (a summary one is expanded to leaves, so its labeled
        # descendants count), then the successor likewise, then any predecessor
        # descendant; if none is on the path the engine's start is kept (still
        # deterministic via sorted edges).
        if len(cycle_ids) > 2:
            ring = cycle_ids[:-1]
            pred_anchors = _with_descendants(str(predecessor.id))
            succ_anchors = _with_descendants(str(successor.id))
            start = next(
                (
                    i
                    for anchors, need_label in (
                        (pred_anchors, True),
                        (succ_anchors, True),
                        (pred_anchors, False),
                    )
                    for i, n in enumerate(ring)
                    if n in anchors and (_labeled(n) or not need_label)
                ),
                None,
            )
            if start is not None:
                ring = ring[start:] + ring[:start]
                cycle_ids = [*ring, ring[0]]

        ordered: list[Task | None] = [
            t if t is not None and (t.id in endpoint_ids or t.project_id in readable) else None
            for t in (tasks_by_id.get(tid) for tid in cycle_ids)
        ]
        self._raise_cycle_error(ordered)

    @staticmethod
    def _new_cycle(
        rows: list[TypedEdge],
        children_map: dict[str, list[str]],
        predecessor: Task,
        successor: Task,
    ) -> list[str] | None:
        """The loop the proposed link closes over ``rows``, or ``None``.

        Differential, unlike the single-project check: a loop already elsewhere in the
        program is not this project's to refuse.
        """
        edges = sorted((p, s) for p, s, _t, _lag in rows)
        proposed = (str(predecessor.id), str(successor.id))
        cycle = find_cycle([*edges, proposed], children_map=children_map).cycle
        if cycle is None or find_cycle(edges, children_map=children_map).cycle is not None:
            return None
        return cycle

    def _edited_pk(self) -> Any:
        """The stored link this write edits, or ``None`` on a create."""
        return self.instance.pk if self.instance is not None else None

    def _scope_graph(
        self, predecessor: Task, successor: Task
    ) -> tuple[list[TypedEdge], dict[str, list[str]]]:
        """The stored links and children map a proposed link is checked against first.

        Cross-project edges must be cycle-checked over the *merged* program graph
        (ADR-0120 D1): an A→B cross edge can close a cycle that is only visible when both
        projects' tasks and deps are present. Same-project edges keep the cheaper
        single-project scope. ``validate()`` has already confirmed a non-null shared
        program for the cross-project case before reaching here.
        """
        if predecessor.project_id != successor.project_id:
            return self._merged_graph(predecessor.project_id)
        # Single bulk pull of the project's tasks gives us both the children_map for
        # summary expansion AND the FK list to scope the dependency edge query. Perf #356.
        task_ids, children_map = _load_project_tasks_and_children_map(predecessor.project_id)
        return _live_links_from(task_ids, exclude_pk=self._edited_pk()), children_map

    def _merged_graph(self, project_id: Any) -> tuple[list[TypedEdge], dict[str, list[str]]]:
        """The merged program's links and children map, for a cross-project link's check."""
        program_id = (
            Project.objects.filter(id=project_id).values_list("program_id", flat=True).first()
        )
        scope_project_ids = (
            list(
                Project.objects.filter(program_id=program_id, is_deleted=False).values_list(
                    "id", flat=True
                )
            )
            if program_id
            else [project_id]
        )
        task_ids, children_map = _load_program_tasks_and_children_map(scope_project_ids)
        return _live_links_from(task_ids, exclude_pk=self._edited_pk()), children_map

    def _program_graph(
        self, project_id: Any
    ) -> tuple[list[TypedEdge], dict[str, list[str]]] | None:
        """The merged program's links and children map, for a same-project link's check.

        ``None`` when the project has no cross-project link, or is in no program: its
        links cannot then be part of a loop or collision outside it. One query in that
        case, four otherwise. The edited row is left out of the links, pending links are
        counted, as the cross-project branch of :meth:`_check_no_cycle` does.
        """
        if not _has_cross_project_link(project_id):
            return None
        member_ids = list(
            Project.objects.filter(
                program_id__in=Project.objects.filter(pk=project_id).values("program_id"),
                is_deleted=False,
            ).values_list("id", flat=True)
        )
        if not member_ids:
            return None
        task_ids, children_map = _load_program_tasks_and_children_map(member_ids)
        return _live_links_from(task_ids, exclude_pk=self._edited_pk()), children_map

    def _lock_endpoints_before_graph_check(self, predecessor: Task, successor: Task) -> None:
        """Hold both endpoints' row locks before reading the graph, for every link type.

        Two structural races turn on a dependency save reading the tree before a
        concurrent restructure commits, then inserting after it does:

        * ADR-0370 (#4830): the check reads whether the predecessor has children, and
          indent, outdent, reparent, create-under-parent, restore, inbound sync, reorder,
          the trash cascades and structural undo all lock the would-be parent row before
          they give it its first child.
        * Summary-to-own-descendant (#4857): ``Design -FS-> Build`` passes ``find_cycle``
          while Build is Design's sibling; a concurrent indent of Build under Design then
          commits, and this INSERT lands with no recheck, leaving ``Design{Build} -FS->
          Build``, which every later recalculation refuses. The #4705 guard in the
          restructure views only sees links that are committed when it runs.

        Taking the same row locks first makes the two serialize, and the graph reads that
        follow (``_check_no_cycle`` loads the tree after this call) run as new statements
        under READ COMMITTED, so they see whatever the winner committed and the loser
        refuses. Every restructure locks the moved task, its whole subtree and the new
        ancestor, and a link the move could make illegal has one endpoint in the moved
        set and the other a new ancestor, so locking *both* endpoints always intersects.
        This is why the lock covers FS/FF too and the successor, not only an SS/SF
        predecessor. The lock is held to commit because ``ATOMIC_REQUESTS`` is on
        (``settings/base.py``).

        Endpoints are locked in pk order so two saves over the same pair in opposite
        directions cannot deadlock each other. What this does **not** do: order itself
        against a restructure, which locks in WBS order (parent, then children). A lock
        cycle with one is still possible; PostgreSQL aborts one transaction, so the
        outcome is a failed request, never the forbidden state committed. ``tasks/bulk``
        can already deadlock across parents in the same way. A deadlock abort surfaces
        to the client as a retryable 409 ``conflict`` (``trueppm_exception_handler``).

        Skipped outside a transaction, where ``select_for_update`` is illegal.
        """
        from django.db import transaction

        if not transaction.get_connection().in_atomic_block:
            return
        list(
            Task.objects.select_for_update()
            .filter(pk__in={predecessor.pk, successor.pk})
            .order_by("pk")
            .values_list("pk", flat=True)
        )

    def _proposed_edge(
        self, predecessor: Task, successor: Task, attrs: dict[str, Any]
    ) -> TypedEdge:
        """The link as it would be after the write, a PATCH merged over the stored row."""
        dep_type = attrs.get("dep_type") or (self.instance.dep_type if self.instance else "FS")
        lag = attrs.get("lag", self.instance.lag if self.instance is not None else 0)
        return (str(predecessor.id), str(successor.id), dep_type, int(lag))

    def _check_no_type_collision(
        self,
        predecessor: Task,
        successor: Task,
        attrs: dict[str, Any],
        children_map: dict[str, list[str]],
        existing: list[TypedEdge],
    ) -> None:
        """Reject an edge whose summary expansion the CPM pass would later refuse.

        Two links of different types that expand onto the same leaf pair (``A -FF-> C``
        beside ``S(A, B) -FS-> C``) make every later recalculation raise, so the write
        is refused here where the caller can act on it. The rule itself is the
        engine's — see :func:`validate_expansion_with_edge` — and the proposed edge is
        taken post-change (``attrs`` merged over the instance on a PATCH) with the
        edited row already excluded from ``existing``.

        The engine words its refusal in task ids. Those are swapped for task names, and
        only for names the caller may read (the cycle refusal's redaction policy), so
        the program-wide scope of a cross-project check cannot disclose a title.
        """
        proposed = self._proposed_edge(predecessor, successor, attrs)
        try:
            validate_expansion_with_edge(existing, proposed, children_map=children_map)
        except InvalidScheduleInput as exc:
            raise serializers.ValidationError(
                {"dep_type": [self._name_task_ids(str(exc), predecessor, successor)]}
            ) from exc

    def _name_task_ids(self, message: str, predecessor: Task, successor: Task) -> str:
        """Replace the quoted task ids in an engine message with readable task names."""
        quoted = set(_QUOTED_UUID.findall(message))
        if not quoted:
            return message
        tasks = {
            str(t.id): t
            for t in Task.objects.filter(id__in=quoted).only("id", "name", "project_id")
        }
        readable = _cycle_readable_project_ids(
            self.context.get("request"), {t.project_id for t in tasks.values()}
        )
        endpoint_ids = {predecessor.id, successor.id}

        def _swap(match: re.Match[str]) -> str:
            t = tasks.get(match.group(1))
            if t is None or not (t.id in endpoint_ids or t.project_id in readable):
                return "another task"
            return "'" + " ".join(t.name.split())[:40] + "'"

        return _QUOTED_UUID.sub(_swap, message)

    def _raise_cycle_error(self, tasks: list[Task] | list[Task | None]) -> None:
        """Raise the structured cycle refusal for an ordered cycle path.

        A ``None`` entry is a node the caller may not see (#4588) or one that no
        longer resolves (deleted concurrently). Either way it becomes an opaque
        placeholder with every field blank — including ``id``, since a task id in
        a project the caller has no role on is itself not theirs to learn — so the
        path keeps its length and the client renders a generic label for it.
        """
        cycle_payload = [
            {
                "id": str(t.id) if t is not None else "",
                "name": t.name if t is not None else "",
                "hex_id": t.short_id if t is not None else "",
            }
            for t in tasks
        ]
        raise CycleDetectedError(cycle_payload)


class TaskRelationSerializer(serializers.ModelSerializer[TaskRelation]):
    """Read/write serializer for an *informational* task-to-task relation (ADR-0455).

    A relation (``relates_to`` / ``blocks`` / ``duplicates``) is a cross-reference,
    not a scheduling :class:`Dependency`: it is inert — no CPM effect, no lag, no
    cycle check, and no schedule recompute on write. Endpoints may sit in the same
    project or in two projects of the **same program** (the ADR-0120 D1 envelope);
    cross-*program* links are rejected (portfolio coordination is Enterprise,
    ADR-0070). Mirrors :class:`DependencySerializer`'s cross-project IDOR/read
    handling and its ``_card_for`` minimal-visibility card, minus the consent gate
    and cycle detection a scheduling edge needs.

    Once created, only ``note`` is editable — the endpoints and the relation type
    are immutable (a PATCH re-pointing them would be a scope-injection vector and a
    silent identity change of the link).
    """

    # Exclude soft-deleted tasks so a relation cannot anchor to a tombstoned row.
    source = serializers.PrimaryKeyRelatedField(  # type: ignore[assignment]
        queryset=Task.objects.filter(is_deleted=False)
    )
    target = serializers.PrimaryKeyRelatedField(queryset=Task.objects.filter(is_deleted=False))
    created_by: serializers.PrimaryKeyRelatedField[Any] = serializers.PrimaryKeyRelatedField(
        read_only=True
    )
    source_card = serializers.SerializerMethodField()
    target_card = serializers.SerializerMethodField()

    class Meta:
        model = TaskRelation
        fields = [
            "id",
            "source",
            "target",
            "relation_type",
            "note",
            "created_by",
            "created_at",
            "source_card",
            "target_card",
        ]
        read_only_fields = ["id", "created_by", "created_at"]

    @extend_schema_field(ExternalTaskCardSerializer(allow_null=True))
    def get_source_card(self, obj: TaskRelation) -> dict[str, Any] | None:
        return self._card_for(obj, obj.source)

    @extend_schema_field(ExternalTaskCardSerializer(allow_null=True))
    def get_target_card(self, obj: TaskRelation) -> dict[str, Any] | None:
        return self._card_for(obj, obj.target)

    def _card_for(self, relation: TaskRelation, task: Task) -> dict[str, Any] | None:
        """Return the D5 minimal card for ``task`` — only on a cross-project relation.

        Same-project relations carry no card: the client already holds both tasks,
        so emitting it would only bloat the payload. The card is populated for both
        endpoints of a cross-project relation so a reader on either side can name a
        counterpart they may not be able to open (never "relates to [redacted]").
        """
        if relation.source.project_id == relation.target.project_id:
            return None
        return dict(ExternalTaskCardSerializer(task).data)

    def _reject_repoint(self, attrs: dict[str, Any]) -> None:
        """Endpoints and type are immutable after creation — a PATCH edits ``note`` only.

        Reject a repoint rather than silently ignore it, so the client can never
        believe it moved a link.
        """
        if self.instance is None:
            return
        if "source" in attrs and attrs["source"].pk != self.instance.source_id:
            raise serializers.ValidationError({"source": _IMMUTABLE_AFTER_CREATE})
        if "target" in attrs and attrs["target"].pk != self.instance.target_id:
            raise serializers.ValidationError({"target": _IMMUTABLE_AFTER_CREATE})
        if "relation_type" in attrs and attrs["relation_type"] != self.instance.relation_type:
            raise serializers.ValidationError({"relation_type": _IMMUTABLE_AFTER_CREATE})

    def _authorize_relation(self, source: Task, target: Task, *, cross_project: bool) -> None:
        """Check write authority on the source (and read on both, when cross-project)."""
        if cross_project:
            # Cross-project relation within one program (ADR-0120 D1): authorize
            # read on both endpoints, reject cross-PROGRAM links, and require write
            # authority on the source (the annotated task).
            self._authorize_cross_project(self.context.get("request"), source, target)
            return
        # Same-project relation — the write authority is "can I edit the source
        # task" (Member-may-annotate-own, PM+ any), enforced by running the view's
        # object-permission set on the source. DRF skips has_object_permission on
        # create, so this is the serializer's job on the create path;
        # perform_create re-checks for defense in depth.
        request = self.context.get("request")
        view = self.context.get("view")
        if request is not None and view is not None:
            view.check_object_permissions(request, source)

    @staticmethod
    def _reject_duplicate(source: Task, target: Task, relation_type: str) -> None:
        """Duplicate dedupe on create (ADR-0455).

        The exact (source, target, type) direction is covered by the DB
        partial-unique constraint; guarding it here too turns what would be a raw
        IntegrityError 500 into a clean 400. For the symmetric ``relates_to`` type
        the reverse direction (B→A when A→B is live) is also a duplicate — the
        constraint cannot see that, so this closes it. ``blocks`` / ``duplicates``
        are directional, so only the exact direction is a duplicate.
        """
        from django.db.models import Q

        dup_q = Q(source=source, target=target)
        if relation_type == RelationType.RELATES_TO:
            dup_q |= Q(source=target, target=source)
        if (
            TaskRelation.objects.filter(relation_type=relation_type, is_deleted=False)
            .filter(dup_q)
            .exists()
        ):
            raise serializers.ValidationError({"detail": "duplicate_relation"})

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        source = attrs.get("source") or (self.instance.source if self.instance else None)
        target = attrs.get("target") or (self.instance.target if self.instance else None)
        relation_type = attrs.get("relation_type") or (
            self.instance.relation_type if self.instance else RelationType.RELATES_TO
        )

        self._reject_repoint(attrs)

        # Both endpoints are required PrimaryKeyRelatedFields, so field-level
        # validation has already supplied them on create and the instance supplies
        # them on update — this guard is a formality that keeps the checks below
        # total rather than a reachable branch.
        if source is None or target is None:
            return attrs

        # Reject a self-link (belt-and-braces with the DB CheckConstraint) — a task
        # cannot relate to itself.
        if source.pk == target.pk:
            raise serializers.ValidationError("A task cannot relate to itself.")

        self._authorize_relation(
            source, target, cross_project=source.project_id != target.project_id
        )
        if self.instance is None:
            self._reject_duplicate(source, target, relation_type)
        return attrs

    def _authorize_cross_project(self, request: Any, source: Task, target: Task) -> None:
        """Authorize a same-program cross-project relation (ADR-0455 / ADR-0120 D5).

        Rejects cross-*program* links with a 400 ``{"detail": "cross_program_relation"}``
        (Enterprise boundary, ADR-0070) and a caller lacking read on either endpoint
        or write on the source with a 403. Mirrors
        :meth:`DependencySerializer._resolve_cross_project_consent` but is simpler:
        an inert relation has no consent gate and no pending state — the source is
        always the write side (the annotated task), the target only needs read.
        """
        from rest_framework.exceptions import PermissionDenied

        from trueppm_api.apps.access.permissions import (
            _is_project_archived,
            can_user_edit_task,
            effective_program_role,
            effective_project_role,
        )

        if request is None:
            # No request context (internal/scripted call) — refuse rather than guess
            # authority. The API path always supplies a request.
            raise serializers.ValidationError(
                "Cross-project relations can only be created through the API."
            )

        src_proj = source.project_id
        tgt_proj = target.project_id

        # One query for both projects' program FKs (avoids a lazy task.project load
        # per endpoint on the write path).
        program_by_project: dict[Any, Any] = dict(
            Project.objects.filter(id__in={src_proj, tgt_proj}).values_list("id", "program_id")
        )
        src_program = program_by_project.get(src_proj)
        tgt_program = program_by_project.get(tgt_proj)

        src_role = effective_project_role(request, src_proj)
        tgt_role = effective_project_role(request, tgt_proj)

        # D5 read-access widening — a member of the task's project, or of its
        # program, may reference it. Checked FIRST (before the cross-PROGRAM 400) so
        # a non-member submitting a foreign UUID gets a uniform 403 and cannot infer
        # the project/program pairing from the error code (the #359 ordering).
        def _can_read(project_role: int | None, program_id: Any) -> bool:
            if project_role is not None:
                return True
            return bool(program_id) and effective_program_role(request, program_id) is not None

        if not _can_read(src_role, src_program) or not _can_read(tgt_role, tgt_program):
            raise PermissionDenied(
                "You need access to both the source and target projects "
                "(or to their shared program) to relate them."
            )

        # Cross-PROGRAM (or program-less) links stay rejected — portfolio
        # coordination is Enterprise (ADR-0070).
        if not src_program or not tgt_program or src_program != tgt_program:
            raise serializers.ValidationError({"detail": "cross_program_relation"})

        # Write authority on the SOURCE (the task the relation annotates): the
        # task-edit predicate (Member-own, PO facet, PM+). The target only needs
        # read (checked above).
        if not can_user_edit_task(request, source):
            raise PermissionDenied(
                "You need write access to the source task to relate it to another task."
            )

        # Archived projects are read-only (#530) — mirror IsProjectNotArchived,
        # which the cross-project create path otherwise skips.
        if _is_project_archived(request, src_proj) or _is_project_archived(request, tgt_proj):
            raise PermissionDenied("Cannot relate a task on an archived project.")


# 5-column model per Claude Design handoff (issue #178).  Per ADR-0039 the
# default JSON shape carries optional `color`, `wip_limit`, and `age_threshold_days`
# keys so new projects render the brand semantic palette without a settings round-trip.
# `age_threshold_days` defaults to None (= "use the client's per-status default"), so an
# unconfigured board keeps the existing aging behavior (#192) until a team tunes it (#410).
# `lanes` defaults to [] (#2967): no named sub-lanes, i.e. one implicit lane per column,
# which is the board every project already has.
_DEFAULT_COLUMNS = [  # codeql[py/unused-global-variable] -- imported by projects.views
    {
        "status": "BACKLOG",
        "label": "Backlog",
        "visible": True,
        "color": "#94A3B8",
        "wip_limit": None,
        "age_threshold_days": None,
        "lanes": [],
    },
    {
        "status": "NOT_STARTED",
        "label": "To Do",
        "visible": True,
        "color": "#64748B",
        "wip_limit": None,
        "age_threshold_days": None,
        "lanes": [],
    },
    {
        "status": "IN_PROGRESS",
        "label": "In Progress",
        "visible": True,
        "color": "#3B82F6",
        "wip_limit": 5,
        "age_threshold_days": None,
        "lanes": [],
    },
    {
        "status": "REVIEW",
        "label": "Review",
        "visible": True,
        "color": "#A855F7",
        "wip_limit": 3,
        "age_threshold_days": None,
        "lanes": [],
    },
    {
        "status": "COMPLETE",
        "label": "Done",
        "visible": True,
        "color": "#22C55E",
        "wip_limit": None,
        "age_threshold_days": None,
        "lanes": [],
    },
]

# Canonical statuses that must appear in every board config.  ON_HOLD is
# excluded — it is a legacy value kept for data compatibility only and is
# never required in new board configurations.
_CANONICAL_STATUSES = frozenset({"BACKLOG", "NOT_STARTED", "IN_PROGRESS", "REVIEW", "COMPLETE"})

_QUOTED_UUID = re.compile(r"'([0-9a-fA-F]{8}-[0-9a-fA-F-]{27})'")
_HEX_COLOR_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")

# Board lane keys (#2967). Lowercase slug so the key is safe as a droppable id, a
# query-string value and a dict key in the counts payload without escaping.
_LANE_KEY_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")

#: Ceiling on named lanes per canonical status column (#2967). The board grid
#: renders one track per lane, so an unbounded list is a horizontal-scroll DoS on
#: the client and an unbounded fan-out in ``annotate_wip_breach``. Six is the
#: widest configuration the design's case 10 wireframes cover.
MAX_LANES_PER_COLUMN = 6


def _require_positive_int_or_none(value: Any, field: str) -> None:
    """Reject anything that is not a positive integer or None.

    ``bool`` is a subclass of ``int``, so True/False must be excluded explicitly
    or ``True`` would silently validate as a wip_limit of 1.
    """
    if value is None:
        return
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise serializers.ValidationError(f"{field} must be a positive integer or null")


def _validate_board_lanes(value: Any, seen_keys: set[str]) -> list[dict[str, Any]]:
    """Validate one column's named lanes and return them normalized (#2967).

    Lanes are a **second axis over** the five canonical statuses, never a
    replacement for them: a column still appears exactly once in ``columns``, so
    this shape is valid by construction against the duplicate-status guard in
    :func:`_validate_board_column` — there is no way to express a lane by
    repeating a status key, which is precisely why the lane list hangs off the
    column rather than sitting beside it.

    ``seen_keys`` is mutated and shared across every column, so lane keys are
    unique **project-wide**, not merely within their column. That is what lets
    ``Task.board_lane`` store the bare key: a key resolves to exactly one
    (status, lane) pair, so a status move can never silently alias a task into a
    different column's lane of the same name.
    """
    if value is None:
        return []
    if not isinstance(value, list):
        raise serializers.ValidationError("lanes must be a list")
    if len(value) > MAX_LANES_PER_COLUMN:
        raise serializers.ValidationError(f"at most {MAX_LANES_PER_COLUMN} lanes per column")
    normalized: list[dict[str, Any]] = []
    for lane in value:
        if not isinstance(lane, dict):
            raise serializers.ValidationError("each lane must be an object")
        key = lane.get("key")
        label = lane.get("label")
        wip_limit = lane.get("wip_limit")
        if not isinstance(key, str) or not _LANE_KEY_RE.fullmatch(key):
            raise serializers.ValidationError(
                "lane key must be 1-32 chars of lowercase letters, digits, '-' or '_'"
            )
        if key in seen_keys:
            raise serializers.ValidationError(f"Duplicate lane key: {key!r}")
        seen_keys.add(key)
        if not isinstance(label, str) or not 1 <= len(label) <= 24:
            raise serializers.ValidationError("lane label must be a string of 1-24 chars")
        _require_positive_int_or_none(wip_limit, "lane wip_limit")
        normalized.append({"key": key, "label": label, "wip_limit": wip_limit})
    return normalized


def _validate_board_column(
    entry: dict[str, Any], seen: set[str], seen_lane_keys: set[str]
) -> dict[str, Any]:
    """Validate one column entry and return it normalized to the known keys.

    ``seen`` is mutated with each accepted status so duplicate detection stays in
    its original position in the guard order — callers rely on which error a
    malformed entry reports first, so the sequence of checks here is significant
    and must not be reordered. ``seen_lane_keys`` carries lane-key uniqueness
    across the whole config (see :func:`_validate_board_lanes`).
    """
    status = entry.get("status")
    label = entry.get("label")
    visible = entry.get("visible")
    color = entry.get("color")
    wip_limit = entry.get("wip_limit")
    age_threshold_days = entry.get("age_threshold_days")
    if status not in _CANONICAL_STATUSES:
        raise serializers.ValidationError(f"Unknown status: {status!r}")
    if status in seen:
        raise serializers.ValidationError(f"Duplicate status: {status!r}")
    seen.add(status)
    if not isinstance(label, str) or len(label) > 32:
        raise serializers.ValidationError("label must be a string ≤ 32 chars")
    if not isinstance(visible, bool):
        raise serializers.ValidationError("visible must be a boolean")
    if color is not None and not (isinstance(color, str) and _HEX_COLOR_RE.fullmatch(color)):
        raise serializers.ValidationError("color must be a #RRGGBB hex string or null")
    _require_positive_int_or_none(wip_limit, "wip_limit")
    _require_positive_int_or_none(age_threshold_days, "age_threshold_days")
    return {
        "status": status,
        "label": label,
        "visible": visible,
        "color": color,
        "wip_limit": wip_limit,
        "age_threshold_days": age_threshold_days,
        "lanes": _validate_board_lanes(entry.get("lanes"), seen_lane_keys),
    }


def board_lane_keys_by_status(columns: list[dict[str, Any]]) -> dict[str, list[str]]:
    """Map each canonical status to its configured lane keys, in board order.

    A status with no configured lanes maps to ``[]`` — one implicit, unnamed lane
    holding every card of that status, which is the pre-#2967 board and stays the
    default for every project that never opens the lane editor.
    """
    out: dict[str, list[str]] = {}
    for col in columns:
        status = col.get("status")
        if not isinstance(status, str):
            continue
        lanes = col.get("lanes") or []
        out[status] = [lane["key"] for lane in lanes if isinstance(lane, dict) and "key" in lane]
    return out


class BoardColumnConfigSerializer(serializers.Serializer[dict[str, Any]]):
    """Read/write serializer for BoardColumnConfig.

    Validates each column entry: status must be one of the five canonical
    statuses, label ≤ 32 chars, visible is a bool. All five canonical statuses
    must appear exactly once (no duplicates, no missing values).

    Optional per-column metadata (ADR-0039, ADR-0164):
        color:              "#RRGGBB" hex string or null
        wip_limit:          positive integer or null
        age_threshold_days: positive integer or null (null = use the client's
                            per-status default; #410 board-aging tuning)
        lanes:              ordered list of named lanes *within* this column
                            (#2967) — ``[{key, label, wip_limit}]``, at most
                            ``MAX_LANES_PER_COLUMN``, keys unique project-wide.
                            Empty (the default) = one implicit lane, i.e. the
                            board as it renders today.

    Why lanes hang off a column rather than sitting beside one: the validator
    below rejects a repeated status, and that rejection is load-bearing —
    ``Task.status`` must stay one of the five canonical values so burndown,
    throughput rollup, MS Project export, saved views and every integration keep
    reading it unchanged. Nesting the lanes makes a duplicate status
    *unexpressible*, so the lane model cannot regress that guard by accident.

    Unknown keys are dropped silently — the validated payload only contains
    the recognized keys, preventing forward-compat key smuggling.
    """

    columns = serializers.ListField(child=serializers.DictField(), allow_empty=False)

    def validate_columns(self, value: list[dict[str, Any]]) -> list[dict[str, Any]]:
        seen: set[str] = set()
        seen_lane_keys: set[str] = set()
        normalized = [_validate_board_column(entry, seen, seen_lane_keys) for entry in value]
        missing = _CANONICAL_STATUSES - seen
        if missing:
            raise serializers.ValidationError(f"Missing statuses: {missing}")
        return normalized


#: Caps on each ``filter_*`` facet list of a saved board view (#2395).
FACET_LIST_MAX_ENTRIES = 200
FACET_ENTRY_MAX_LENGTH = 128
#: The same limit ``GET /tasks/?q=`` has (``task_filters.MAX_TEXT_LENGTH``).
_SAVED_VIEW_QUERY_MAX_LENGTH = 200
#: The project views that offer saved views (ADR-1795).
_SAVED_VIEW_HOMES = frozenset({"board", "grid", "schedule", "backlog"})
_SAVED_VIEW_FLAGS = ("filter_critical", "filter_blocked", "filter_leaf", "filter_unestimated")


class BoardSavedViewSerializer(serializers.ModelSerializer[BoardSavedView]):
    """Read/write serializer for BoardSavedView.

    A view is saved on one project view (``config.home_view``: board, grid, schedule or
    backlog) and can be opened on any of them; the client applies the filters that view
    understands (ADR-1795).

    config is validated on write to enforce the known schema keys and value
    ranges. Unknown keys are dropped silently to allow forward-compatible
    extensions without breaking older clients. On an update, a version 4 key the
    request leaves out keeps its stored value.

    On read, config is run through the forward-migration registry
    (``schema_migrations.migrate_payload``, ADR-0086 / ADR-0204): a stale stored
    payload is upgraded to the current shape before any client sees it, and the
    resolved ``schema_version`` is returned alongside. New writes are stamped at
    the current version explicitly by the view layer (mirroring how it also
    stamps ``server_version`` rather than trusting a model default — see
    ``BoardSavedView``'s docstring for why the field default itself stays put),
    so the migration chain is a no-op for them and only rewrites genuinely
    older rows.

    created_by is set automatically from request.user on create and is
    read-only thereafter.
    """

    # Integer user PK, matching ``created_by`` on every other schema — it was briefly
    # a stringified PK in the 0.4 betas, which no client could join across resources.
    created_by: serializers.PrimaryKeyRelatedField[Any] = serializers.PrimaryKeyRelatedField(
        read_only=True, allow_null=True
    )

    def to_representation(self, instance: BoardSavedView) -> dict[str, Any]:
        """Upgrade the stored config to the current shape on read.

        The stored payload's version is the model's ``schema_version`` column
        (rows predating the convention carry the migration default of 1 and run
        the v1->v2->v3 chain to pick up the four ``filter_*`` keys). Passing it
        explicitly keeps the column as the single source of truth for "which
        shape is this" rather than sniffing the payload.
        """
        data = super().to_representation(instance)
        config = data.get("config")
        if isinstance(config, dict):
            upgraded, version = migrate_payload(
                SURFACE_BOARD_SAVED_VIEW,
                config,
                from_version=instance.schema_version,
            )
            # schema_version is exposed as a sibling metadata field, not mixed
            # into the config settings blob — keep config the clean settings keys.
            upgraded.pop("schema_version", None)
            data["config"] = upgraded
            data["schema_version"] = version
        return data

    def _validate_facet_list(
        self, value: dict[str, Any], key: str, valid_values: frozenset[str] | None
    ) -> list[str]:
        """Validate and normalize one ``filter_*`` facet key (#1918).

        ``filter_assignees`` and ``filter_labels`` carry opaque resource ids
        (assignees additionally carry the client's "unassigned" sentinel) with no
        fixed enum — ``valid_values=None`` skips the membership check and only
        enforces "list of strings". The priority and due-window facets *do* have
        a closed vocabulary (mirrors the web ``PriorityBand`` / ``DueWindow``
        unions in ``boardFacets.ts``), so those reject unknown tokens rather than
        silently dropping them: a typo'd or stale token should surface as a 400,
        not vanish.
        """
        raw = value.get(key, [])
        if not isinstance(raw, list) or not all(isinstance(v, str) for v in raw):
            raise serializers.ValidationError(f"config.{key} must be a list of strings")
        # Bounded before anything else (#2395): a saved view is re-served to every
        # member on every board load, so an unbounded list is storage plus response
        # amplification. Refuse rather than truncate — a silently shortened filter
        # is the same fail-open class #2385 fixed.
        if len(raw) > FACET_LIST_MAX_ENTRIES:
            raise serializers.ValidationError(
                f"config.{key} may contain at most {FACET_LIST_MAX_ENTRIES} entries"
            )
        if any(len(v) > FACET_ENTRY_MAX_LENGTH for v in raw):
            raise serializers.ValidationError(
                f"config.{key} entries may be at most {FACET_ENTRY_MAX_LENGTH} characters"
            )
        if valid_values is not None:
            unknown = [v for v in raw if v not in valid_values]
            if unknown:
                raise serializers.ValidationError(
                    f"config.{key} contains unknown value(s) {unknown}; "
                    f"must be a subset of {sorted(valid_values)}"
                )
        # De-dupe while preserving order — a repeated token is a no-op client
        # bug, not something worth rejecting.
        return list(dict.fromkeys(raw))

    def _with_stored_v4_keys(self, value: dict[str, Any]) -> dict[str, Any]:
        """On an update, fill each absent version 4 key from the stored view.

        A 0.4 client repairs a deleted label by sending the whole ``config`` it knows.
        Defaulting what it left out would quietly widen a view saved by a newer client.
        """
        if self.instance is None:
            return value
        stored = self.instance.config
        return {
            **{k: stored[k] for k in BOARD_VIEW_V4_DEFAULTS if k in stored},
            **value,
        }

    @staticmethod
    def _validate_optional_id(value: dict[str, Any], key: str) -> str | None:
        """A sprint or epic id (or ``none``), bounded but not checked for existence.

        Like a label id, it is a criterion and not access: a deleted one must survive so the
        client can show a filter that matches nothing.
        """
        raw = value.get(key)
        if raw is None or raw == "":
            return None
        if not isinstance(raw, str) or len(raw) > FACET_ENTRY_MAX_LENGTH:
            raise serializers.ValidationError(
                f"config.{key} must be null or a string of at most "
                f"{FACET_ENTRY_MAX_LENGTH} characters"
            )
        return raw

    def validate_config(self, value: Any) -> dict[str, Any]:
        if not isinstance(value, dict):
            raise serializers.ValidationError("config must be an object")
        sort = value.get("sort", "priority")
        if sort not in _VALID_SORT_KEYS:
            raise serializers.ValidationError(
                f"config.sort must be one of {sorted(_VALID_SORT_KEYS)}"
            )
        evm_mode = value.get("evm_mode", "off")
        if evm_mode not in _VALID_EVM_MODES:
            raise serializers.ValidationError(
                f"config.evm_mode must be one of {sorted(_VALID_EVM_MODES)}"
            )
        for bool_key in ("show_wip", "show_col_tints", "show_cost", "risk_linked_only"):
            v = value.get(bool_key)
            if v is not None and not isinstance(v, bool):
                raise serializers.ValidationError(f"config.{bool_key} must be a boolean")
        filter_assignees = self._validate_facet_list(value, "filter_assignees", None)
        filter_priority = self._validate_facet_list(value, "filter_priority", _VALID_PRIORITY_BANDS)
        filter_due = self._validate_facet_list(value, "filter_due", _VALID_DUE_WINDOWS)
        # Label ids are deliberately *not* checked for existence here (#2385).
        # A label deleted after the view was saved must survive in the stored
        # config so the client can render the deleted-label tombstone and offer
        # repair; validating here would silently rewrite the user's saved view
        # on the next save, which is the same fail-open data loss this fixes.
        filter_labels = self._validate_facet_list(value, "filter_labels", None)
        value = self._with_stored_v4_keys(value)
        home_view = value.get("home_view", "board")
        if not isinstance(home_view, str) or home_view not in _SAVED_VIEW_HOMES:
            raise serializers.ValidationError(
                f"config.home_view must be one of {sorted(_SAVED_VIEW_HOMES)}"
            )
        query = value.get("filter_q", "")
        if not isinstance(query, str) or len(query) > _SAVED_VIEW_QUERY_MAX_LENGTH:
            raise serializers.ValidationError(
                "config.filter_q must be a string of at most "
                f"{_SAVED_VIEW_QUERY_MAX_LENGTH} characters"
            )
        for flag in _SAVED_VIEW_FLAGS:
            if not isinstance(value.get(flag, False), bool):
                raise serializers.ValidationError(f"config.{flag} must be a boolean")
        return {
            "sort": sort,
            "show_wip": bool(value.get("show_wip", True)),
            "show_col_tints": bool(value.get("show_col_tints", True)),
            "evm_mode": evm_mode,
            "show_cost": bool(value.get("show_cost", False)),
            "risk_linked_only": bool(value.get("risk_linked_only", False)),
            "filter_assignees": filter_assignees,
            "filter_priority": filter_priority,
            "filter_due": filter_due,
            "filter_labels": filter_labels,
            "home_view": home_view,
            "filter_q": query,
            "filter_status": self._validate_facet_list(
                value, "filter_status", frozenset(TaskStatus.values)
            ),
            "filter_governance": self._validate_facet_list(
                value, "filter_governance", frozenset(GovernanceClass.values)
            ),
            "filter_sprint": self._validate_optional_id(value, "filter_sprint"),
            "filter_epic": self._validate_optional_id(value, "filter_epic"),
            "filter_readiness": self._validate_facet_list(
                value, "filter_readiness", frozenset(DorState.values)
            ),
            **{flag: value.get(flag, False) for flag in _SAVED_VIEW_FLAGS},
        }

    class Meta:
        model = BoardSavedView
        fields = [
            "id",
            "name",
            "config",
            "schema_version",
            "created_by",
            "server_version",
            "created_at",
            "updated_at",
        ]
        read_only_fields = [
            "id",
            "schema_version",
            "server_version",
            "created_by",
            "created_at",
            "updated_at",
        ]


class _RiskOwnerField(serializers.PrimaryKeyRelatedField[Any]):
    """The ``Risk.owner`` write FK, resolvable only among the project's live members (#5164).

    The queryset is the authorization rule, as in :class:`_TaskAssigneeField`: a pk
    that names no account and a pk that names a non-member both miss it and raise the
    same ``does_not_exist`` error at the same stage. A membership check in
    ``validate()`` gave two different answers for those cases — an account-id oracle —
    and is skipped entirely when another field already failed.
    """

    default_error_messages = {
        "does_not_exist": "The owner must be a member of this project.",
    }

    def get_queryset(self) -> Any:
        users = get_user_model()._default_manager
        parent = cast("RiskSerializer", self.parent)
        project_pk = parent.project_pk()
        if not project_pk:
            return users.none()
        return users.filter(
            is_active=True,
            pk__in=ProjectMembership.objects.filter(
                project_id=project_pk,
                project__is_deleted=False,
                is_deleted=False,
            ).values("user_id"),
        )


class RiskSerializer(serializers.ModelSerializer[Risk]):
    """Read/write serializer for project risks.

    severity is a computed read-only field (probability × impact); it is not
    stored in the database to avoid write-consistency hazards.

    tasks is a writable PrimaryKeyRelatedField that accepts task UUIDs on
    create and update.  The viewset annotates a severity DB expression on the
    queryset so OrderingFilter can sort without round-tripping to Python.
    """

    owner = _RiskOwnerField(
        queryset=get_user_model()._default_manager.all(), required=False, allow_null=True
    )
    severity = serializers.SerializerMethodField()
    owner_name = serializers.SerializerMethodField()
    owner_initials = serializers.SerializerMethodField()
    short_id_display = serializers.SerializerMethodField()
    qualified_id = serializers.SerializerMethodField()
    tasks = serializers.PrimaryKeyRelatedField(
        many=True,
        queryset=Task.objects.filter(is_deleted=False),
        required=False,
    )
    task_qualified_ids = serializers.SerializerMethodField(
        help_text="The linked tasks' citable references (``PLAT-T-10``), in ``tasks`` order."
    )

    @extend_schema_field(serializers.ListField(child=serializers.CharField()))
    def get_task_qualified_ids(self, obj: Risk) -> list[str]:
        """Reads the prefetched ``tasks``; a risk's tasks are in its own project."""
        return [
            format_qualified_ref(
                obj.project.code if t.project_id == obj.project_id else "",
                format_short_id_display(t.short_id, "T"),
            )
            for t in obj.tasks.all()
        ]

    def get_severity(self, obj: Risk) -> int:
        return obj.probability * obj.impact

    def get_short_id_display(self, obj: Risk) -> str:
        """Compact, in-project risk identifier — ``R-007`` (#929).

        Server-owned so every client (web, mobile, MCP) renders the same string
        instead of re-deriving it; three web formatters independently mis-parsed
        the old hex ``short_id`` and collapsed every risk to ``R-0000``. The raw
        ``short_id`` is now a decimal sequence; pad to 3 digits, overflowing
        naturally past 999 (``R-1000``). Defensive fallbacks cover the empty and
        (post-migration impossible) non-numeric cases.
        """
        return format_risk_short_id_display(obj.short_id)

    def get_qualified_id(self, obj: Risk) -> str:
        """Fully-qualified risk identifier for exports / cross-project surfaces.

        ``<PROJECT CODE>-R-007`` when the project has a ``code`` (#520), else the
        compact form. The qualified form disambiguates ``R-7`` across projects in
        a portfolio PDF or CSV (Marcus's 🔴 on #929). ``project`` is already
        ``select_related`` on the RiskViewSet queryset, so this is not an N+1.
        """
        display = self.get_short_id_display(obj)
        code = obj.project.code if obj.project_id else ""
        return f"{code}-{display}" if code and display else display

    def get_owner_name(self, obj: Risk) -> str | None:
        """Display name for the owner — first+last, falling back to username.

        Resolved here instead of via a select_related on the queryset to keep
        the registry list payload small when callers don't need it (mobile).
        """
        owner = obj.owner
        if owner is None:
            return None
        name = f"{owner.first_name} {owner.last_name}".strip()
        return name if name else owner.username

    def get_owner_initials(self, obj: Risk) -> str | None:
        owner = obj.owner
        if owner is None:
            return None
        parts: list[str] = []
        if owner.first_name:
            parts.append(owner.first_name[0].upper())
        if owner.last_name:
            parts.append(owner.last_name[0].upper())
        if parts:
            return "".join(parts[:2])
        return owner.username[:2].upper()

    def validate_probability(self, value: int) -> int:
        if not 1 <= value <= 5:
            raise serializers.ValidationError("probability must be between 1 and 5.")
        return value

    def validate_impact(self, value: int) -> int:
        if not 1 <= value <= 5:
            raise serializers.ValidationError("impact must be between 1 and 5.")
        return value

    def validate_tasks(self, tasks: list[Task]) -> list[Task]:
        if len(tasks) > 10:
            raise serializers.ValidationError("A risk may link to at most 10 tasks.")
        return tasks

    def validate_mitigation_due_date(self, value: Any) -> Any:
        # Non-blocking: accept past dates so PMs can save overdue risks without
        # being blocked. The overdue state is surfaced as a UI badge on the
        # client; blocking here would prevent updating other fields on a risk
        # whose mitigation deadline has already slipped.
        return value

    def project_pk(self) -> str:
        """The project this write targets: the stored one on update, the URL's on create.

        ``project`` is read-only, so it is never in the body. Empty when it cannot be
        determined (no request, no instance), which makes the owner queryset empty.
        """
        request = self.context.get("request")
        if self.instance:
            return str(self.instance.project_id)
        if request is not None:
            return str(request.parser_context["kwargs"].get("project_pk", ""))
        return ""

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # All linked tasks must belong to the same project as the risk.
        project_pk = self.project_pk()
        tasks = attrs.get("tasks", [])
        if project_pk and tasks:
            bad = [t for t in tasks if str(t.project_id) != project_pk]
            if bad:
                raise serializers.ValidationError(
                    {"tasks": "All linked tasks must belong to the same project as this risk."}
                )

        # The owner membership rule (#1725) lives on ``_RiskOwnerField``'s queryset (#5164).
        return attrs

    class Meta:
        model = Risk
        fields = [
            "id",
            "server_version",
            "short_id",
            "short_id_display",
            "qualified_id",
            "project",
            "title",
            "description",
            "status",
            "probability",
            "impact",
            "severity",
            "category",
            "response",
            "mitigation_due_date",
            "trigger",
            "contingency",
            "notes",
            "owner",
            "owner_name",
            "owner_initials",
            "created_by",
            "created_at",
            "updated_at",
            "tasks",
            "task_qualified_ids",
        ]
        read_only_fields = [
            "id",
            "server_version",
            "short_id",
            "short_id_display",
            "qualified_id",
            "project",
            "severity",
            "owner_name",
            "owner_initials",
            "created_by",
            "created_at",
            "updated_at",
        ]


class RiskImportIssueSerializer(serializers.Serializer[Any]):
    """One per-row problem from a CSV import — a skipped error or a coercion warning."""

    row = serializers.IntegerField(help_text="Spreadsheet line (header is row 1).")
    field = serializers.CharField(help_text="The column the problem relates to.")
    message = serializers.CharField()


class RiskImportResultSerializer(serializers.Serializer[Any]):
    """Outcome of a risk CSV import (issue 223): counts plus per-row diagnostics."""

    imported = serializers.IntegerField(help_text="Risks created.")
    skipped = serializers.IntegerField(help_text="Rows dropped due to an error.")
    # `errors` shadows Serializer.errors (the validation-error property); this
    # serializer is output-only (used for the response schema, never to validate),
    # so the declared field is what we want. The ignore is the type clash only.
    errors = RiskImportIssueSerializer(many=True)  # type: ignore[assignment]
    warnings = RiskImportIssueSerializer(many=True)


class RiskCommentAuthorSerializer(serializers.Serializer[Any]):
    """Minimal author representation embedded in RiskCommentSerializer."""

    id = serializers.UUIDField()
    display_name = serializers.SerializerMethodField()

    def get_display_name(self, obj: Any) -> str:
        name: str = obj.get_full_name() or obj.username
        return name


class RiskCommentSerializer(serializers.ModelSerializer[RiskComment]):
    """Read/write serializer for append-only risk comments.

    author is read-only and set from request.user in perform_create.
    message must be non-blank.
    No update or delete operations are exposed.
    """

    author = RiskCommentAuthorSerializer(read_only=True)

    def validate_message(self, value: str) -> str:
        if not value.strip():
            raise serializers.ValidationError("Message cannot be blank.")
        return value

    class Meta:
        model = RiskComment
        fields = ["id", "author", "message", "created_at"]
        read_only_fields = ["id", "author", "created_at"]


# ---------------------------------------------------------------------------
# Sprint serializers (ADR-0037)
# ---------------------------------------------------------------------------


class MilestoneForecastSerializer(serializers.Serializer[dict[str, Any]]):
    """A milestone's P50 to P80 band and confidence tier (``milestone_confidence``, #1103).

    Render ``p50`` and ``p80`` together. Neither date, nor the tier alone, is the
    forecast. Below the velocity audience (ADR-0104) every field is still served: it
    carries dates and the coarse tier, never a velocity figure.
    """

    status = serializers.ChoiceField(
        choices=MilestoneForecastStatus.choices,
        help_text="`not_computed` means there is no band; `reason` says why.",
    )
    reason = serializers.ChoiceField(choices=MilestoneForecastReason.choices, allow_null=True)
    p50 = serializers.DateField(allow_null=True)
    p80 = serializers.DateField(allow_null=True)
    p80_delta_days = serializers.IntegerField(
        allow_null=True,
        help_text=(
            "Calendar days from the milestone's scheduled finish to `p80`; positive = "
            "`p80` is later. If that finish has moved since the forecast, the move is "
            "counted in working time. Null with no band or no scheduled finish."
        ),
    )
    confidence = serializers.ChoiceField(
        choices=ForecastConfidence.choices,
        allow_null=True,
        help_text=METRIC_DEFINITIONS["milestone_confidence"],
    )
    basis = serializers.ChoiceField(
        choices=ForecastBasis.choices,
        allow_null=True,
        help_text="Label `velocity_band` dates as an estimate, not as simulated percentiles.",
    )
    as_of = serializers.DateTimeField(allow_null=True, help_text="When the forecast was taken.")
    as_of_sprint_name = serializers.CharField(
        allow_null=True,
        help_text="The project's last sprint to close before the forecast was taken.",
    )
    age_days = serializers.IntegerField(
        allow_null=True, help_text="Whole days since `as_of`, on the project's own clock."
    )
    is_stale = serializers.BooleanField(
        help_text="Say so wherever the dates are shown when this is true."
    )
    stale_reason = serializers.ChoiceField(
        choices=MilestoneForecastStaleReason.choices, allow_null=True
    )
    definition = serializers.CharField(help_text="What `confidence` measures, in words.")


class SprintSerializer(serializers.ModelSerializer[Sprint]):
    """Read/write serializer for sprints.

    State, committed_*, completed_*, activated_at, closed_at are read-only —
    they are written by the dedicated activate/close actions, not by PATCH.

    completion_ratio_* are computed from snapshotted committed/completed
    fields and only become non-null after sprint close.
    """

    short_id_display = serializers.SerializerMethodField()
    qualified_id = serializers.SerializerMethodField()
    completion_ratio_points = serializers.SerializerMethodField()
    completion_ratio_tasks = serializers.SerializerMethodField()
    target_milestone_detail = serializers.SerializerMethodField()
    # ADR-0106 §1 records WHO bound this sprint to its milestone, but only as a user
    # id — which no card can render. Expose the display name alongside it, matching
    # the met_by_name / acknowledged_by_name convention already used for the same
    # "who did this" question elsewhere in this module (#2641).
    milestone_bound_by_name = serializers.SerializerMethodField()
    pending_count = serializers.SerializerMethodField()
    oldest_pending_request_at = serializers.SerializerMethodField()
    pending_slip_count = serializers.SerializerMethodField()
    wip_count = serializers.SerializerMethodField()
    current_points = serializers.SerializerMethodField()
    done_points = serializers.SerializerMethodField()
    current_task_count = serializers.SerializerMethodField()
    done_task_count = serializers.SerializerMethodField()

    def get_short_id_display(self, obj: Sprint) -> str:
        """Compact sprint reference — ``SP-3`` (#2671).

        Sprints share the hex ``object_sequence`` counter with Tasks
        (``_next_short_id``, models.py), so the raw ``short_id`` is the same
        zero-padded hex — the tenth sprint's is ``0000000A``. This serializer
        used to hand-roll ``f"SP-{obj.short_id}"``, which never decoded that hex
        and rendered ``SP-0000000A`` on every Sprint surface (Planning rail,
        board sprint header, My Work active-sprint card, retro, …) — the exact
        bug #2430 already fixed for Task, just never applied here. Route through
        the shared decoder instead of re-deriving it a third time.
        """
        return format_short_id_display(obj.short_id, "SP")

    def get_qualified_id(self, obj: Sprint) -> str:
        """Project-qualified sprint reference — ``PLAT-SP-3`` (#2671, ADR-1237).

        Sprint had no qualified reference at all before this, unlike Task
        (#2430) and Risk (#929). Keeps the ``SP-`` marker, matching Task's own
        ``T-`` marker and Risk's ``R-`` marker: Sprint and Task share the same
        hex counter, so a bare ``PLAT-3`` would otherwise be ambiguous between
        "task 3" and "sprint 3" once both entity kinds are qualified with the
        same project code. Falls back to the compact form when the project has
        no code (#520).
        """
        display = self.get_short_id_display(obj)
        code = obj.project.code if obj.project_id else ""
        return f"{code}-{display}" if code and display else display

    def get_pending_count(self, obj: Sprint) -> int:
        """Number of tasks pending acceptance in this sprint (ADR-0102 §5).

        Drives the "Forecast reflects accepted scope only — N items pending"
        copy. Prefers the ``pending_count`` annotation set on the list/detail
        queryset (SprintViewSet.get_queryset) to avoid an N+1; falls back to a
        single COUNT for callers that build the sprint outside that queryset
        (the activate/close/cancel actions construct the instance directly).
        """
        annotated = getattr(obj, "pending_count", None)
        if annotated is not None:
            return int(annotated)
        from trueppm_api.apps.projects.models import Task

        return Task.objects.filter(sprint_id=obj.pk, sprint_pending=True, is_deleted=False).count()

    def get_oldest_pending_request_at(self, obj: Sprint) -> str | None:
        """When the longest-waiting commitment change in this sprint was requested.

        Both kinds count (an injection and a date slip each await a decision), so it
        can be set while ``pending_count``, which counts injected tasks only, is 0;
        the caption names both kinds for that reason. Deleted tasks are skipped.

        ADR-1485 D8: the sprint band shows the pending count with the age of the
        oldest request, so a change nobody has decided cannot age out of sight.
        Prefers the ``oldest_pending_request_at`` annotation from
        ``SprintViewSet.get_queryset`` (a correlated subquery, so it cannot fan out the
        task counts); falls back to one query for instances built outside it.
        """
        annotated = getattr(obj, "oldest_pending_request_at", _UNSET)
        if annotated is _UNSET:
            from django.db.models import Min

            from trueppm_api.apps.projects.models import ScopeChangeStatus

            annotated = obj.scope_changes.filter(
                status=ScopeChangeStatus.PENDING, task__is_deleted=False
            ).aggregate(oldest=Min("added_at"))["oldest"]
        return annotated.isoformat() if annotated else None

    def get_pending_slip_count(self, obj: Sprint) -> int:
        """Number of date-slip requests in this sprint awaiting a decision (ADR-1485 D8).

        ``pending_count`` counts injected tasks only (``sprint_pending``); a slip
        leaves its task committed, so it never shows there. The sprint band shows
        this beside it so a pending slip is counted, not only aged. Deleted tasks
        are skipped, as in ``oldest_pending_request_at``. Prefers the annotation
        from ``SprintViewSet.get_queryset``; falls back to one COUNT.
        """
        annotated = getattr(obj, "pending_slip_count", None)
        if annotated is not None:
            return int(annotated)
        from trueppm_api.apps.projects.models import ScopeChangeKind, ScopeChangeStatus

        return obj.scope_changes.filter(
            status=ScopeChangeStatus.PENDING, kind=ScopeChangeKind.SLIP, task__is_deleted=False
        ).count()

    def get_wip_count(self, obj: Sprint) -> int:
        """Number of in-flight tasks in this sprint (#546).

        Drives the SprintPanel WIP chip "WIP {wip_count}/{wip_limit}".
        "In flight" is the IN_PROGRESS + REVIEW pair — the two columns that
        carry per-column WIP limits by default — not BACKLOG/NOT_STARTED/COMPLETE.
        Prefers the ``wip_count`` annotation set on the list/detail queryset to
        avoid an N+1; falls back to a single COUNT for the activate/close/cancel
        actions that build the instance outside that queryset.
        """
        annotated = getattr(obj, "wip_count", None)
        if annotated is not None:
            return int(annotated)
        from trueppm_api.apps.projects.models import Task, TaskStatus

        return Task.objects.filter(
            sprint_id=obj.pk,
            is_deleted=False,
            status__in=(TaskStatus.IN_PROGRESS, TaskStatus.REVIEW),
        ).count()

    def _scope_total(self, obj: Sprint, name: str) -> int:
        """One live scope total, from the queryset annotation or one shared aggregate."""
        annotated = getattr(obj, f"live_{name}", None)
        if annotated is not None:
            return int(annotated)
        totals: dict[str, int] | None = getattr(obj, "_live_scope_totals", None)
        if totals is None:
            from trueppm_api.apps.projects.services import sprint_live_scope_totals

            totals = sprint_live_scope_totals(obj.pk)
            obj._live_scope_totals = totals  # type: ignore[attr-defined]
        return totals[name]

    def get_current_points(self, obj: Sprint) -> int:
        """Story points in the sprint now, accepted work only (ADR-0102 §1).

        Live, unlike ``committed_points`` (the activation snapshot): an accepted
        addition counts, a pending one does not, and a removed task drops out.
        """
        return self._scope_total(obj, "current_points")

    def get_done_points(self, obj: Sprint) -> int:
        """Points of the ``current_points`` tasks that are complete, so never more than it.

        Live, unlike ``completed_points``, which is written at close and is null before.
        """
        return self._scope_total(obj, "done_points")

    def get_current_task_count(self, obj: Sprint) -> int:
        """Tasks behind ``current_points``: the unit for a sprint nobody has estimated."""
        return self._scope_total(obj, "current_task_count")

    def get_done_task_count(self, obj: Sprint) -> int:
        """Completed tasks among ``current_task_count``."""
        return self._scope_total(obj, "done_task_count")

    def get_completion_ratio_points(self, obj: Sprint) -> float | None:
        committed = obj.committed_points or 0
        if not committed:
            return None
        return round((obj.completed_points or 0) / committed, 4)

    def get_completion_ratio_tasks(self, obj: Sprint) -> float | None:
        committed = obj.committed_task_count or 0
        if not committed:
            return None
        return round((obj.completed_task_count or 0) / committed, 4)

    def get_milestone_bound_by_name(self, obj: Sprint) -> str | None:
        """Display name of whoever bound this sprint to its milestone (#2641).

        Null whenever the sprint is unbound, or was bound via the legacy FK PATCH
        that predates ADR-0106 §1's provenance fields — the card renders the
        attribution line only when a name resolves, so a legacy binding degrades
        to no line rather than to "Bound by nobody".
        """
        user = obj.milestone_bound_by
        if user is None:
            return None
        return user.get_full_name() or user.get_username()

    @extend_schema_field(
        inline_serializer(
            name="SprintTargetMilestoneDetail",
            fields={
                "id": serializers.UUIDField(),
                "qualified_id": serializers.CharField(),
                "name": serializers.CharField(),
                "wbs_path": serializers.CharField(allow_null=True),
                "finish": serializers.DateField(allow_null=True),
                "predecessor_ids": serializers.ListField(
                    child=serializers.UUIDField(),
                    help_text=(
                        "The milestone's predecessor tasks. A predecessor in a project "
                        "you have no access to is not listed."
                    ),
                ),
                "predecessor_qualified_ids": serializers.ListField(
                    child=serializers.CharField(),
                    help_text="Citable references, in `predecessor_ids` order.",
                ),
                "rollup": MilestoneRollupPayloadSerializer(allow_null=True),
                "targeting_sprint_count": serializers.IntegerField(
                    help_text=(
                        "How many sprints feed this milestone's rollup. Unlike "
                        "`rollup.sprint_count`, canceled sprints are not counted."
                    )
                ),
                "targeting_sprints": MilestoneTargetingSprintSerializer(many=True),
                "forecast": MilestoneForecastSerializer(),
            },
            allow_null=True,
        )
    )
    def get_target_milestone_detail(self, obj: Sprint) -> dict[str, Any] | None:
        """Inline the milestone task so the Sprints UI can render the
        "Advancing to milestone" card without a second round-trip.

        Returns ``None`` when no milestone is linked. The nested shape is
        read-only — writes still go through ``target_milestone`` (the FK id).

        Includes ``rollup`` (ADR-0074): the same payload that appears on
        ``TaskSerializer.milestone_rollup`` so the AdvancingToMilestoneCard
        and the Gantt show one number, not two. ``targeting_sprints`` names every
        sprint behind that number, so a reader of one sprint can see that the
        rollup is the milestone's and not theirs (#2644).
        """
        milestone = obj.target_milestone
        if milestone is None:
            return None
        from trueppm_api.apps.projects.models import Dependency

        # Fast path (#999): SprintViewSet.list batches every page milestone's rollup
        # and attaches it as ``_target_milestone_feed`` on the sprint. A single
        # retrieve / action has no batch and computes on read.
        from trueppm_api.apps.projects.services import batch_milestone_feeds

        feed = getattr(obj, "_target_milestone_feed", None)
        if feed is None:
            feed = batch_milestone_feeds([milestone])[milestone.pk]
        forecast = getattr(obj, "_target_milestone_forecast", None)
        if forecast is None:
            forecast = milestone_confidence([milestone])[milestone.pk]
        # The inline shape is returned as-is, so its dates must be serialized here.
        forecast = MilestoneForecastSerializer(forecast).data

        wbs = milestone.wbs_path
        # ADR-0094 §3 (#866): the planning bridge banner shows "N of M predecessor
        # tasks land in this sprint". The intersection is derived client-side
        # (vitest-tested) from the raw predecessor task ids exposed here — keeping
        # the graph fact server-owned (API-first) without a per-sprint join here.
        #
        # 🔴-3: use the prefetched predecessor_set when SprintViewSet.get_queryset()
        # has attached it; fall back to a live query on retrieve / action paths that
        # bypass the annotated queryset.
        prefetched_deps = getattr(milestone, "_prefetched_predecessor_deps", None)
        if prefetched_deps is not None:
            predecessors = [
                (d.predecessor_id, d.predecessor.short_id, d.predecessor.project)
                for d in prefetched_deps
            ]
        else:
            predecessors = [
                (d.predecessor_id, d.predecessor.short_id, d.predecessor.project)
                for d in Dependency.live.filter(
                    successor_id=milestone.pk, predecessor__is_deleted=False
                ).select_related("predecessor__project")
            ]
        # A predecessor may sit in another project of the program (ADR-0120). Only
        # those the caller can read are listed, in both arrays.
        foreign = {
            d.predecessor.project_id
            for row in _page_rows(self, obj)
            if row.target_milestone_id is not None
            for d in getattr(row.target_milestone, "_prefetched_predecessor_deps", [])
            if d.predecessor.project_id != row.project_id
        } | {p.pk for _, _, p in predecessors if p.pk != obj.project_id}
        readable = _page_readable_project_ids(self, foreign)
        predecessors = [
            row for row in predecessors if row[2].pk == obj.project_id or row[2].pk in readable
        ]
        return {
            "id": str(milestone.pk),
            "qualified_id": format_qualified_ref(
                obj.project.code if milestone.project_id == obj.project_id else "",
                format_short_id_display(milestone.short_id, "T"),
            ),
            "name": milestone.name,
            "wbs_path": str(wbs) if wbs else None,
            "finish": milestone.early_finish.isoformat() if milestone.early_finish else None,
            "predecessor_ids": [str(pid) for pid, _, _ in predecessors],
            "predecessor_qualified_ids": [
                format_qualified_ref(p.code, format_short_id_display(short_id, "T"))
                for _, short_id, p in predecessors
            ],
            "rollup": feed.rollup,
            "forecast": forecast,
            "targeting_sprint_count": len(feed.sprints),
            "targeting_sprints": feed.sprints,
        }

    def validate_target_milestone(self, value: Task | None) -> Task | None:
        """Bind the FK only to a milestone task in the sprint's own project.

        The provenance-aware promote/unbind endpoints (ADR-0106 §2) are the
        richer binding path, but ADR-0074 still allows setting this FK directly
        at planning time. Without this guard that direct write accepts any
        task pk — including one in another project (an IDOR) or a non-milestone
        task. Scope it to the sprint's project and require ``is_milestone``.
        """
        if value is None:
            return value
        # Project is in attrs on neither create nor update (it is set from the
        # nested URL in perform_create); resolve it from the instance on update
        # and from the view's ``project_pk`` kwarg on create.
        project_id: Any = self.instance.project_id if self.instance is not None else None
        if project_id is None:
            view = self.context.get("view")
            project_id = getattr(view, "kwargs", {}).get("project_pk") if view else None
        if project_id is not None and str(value.project_id) != str(project_id):
            raise serializers.ValidationError("Milestone must belong to the same project.")
        if not value.is_milestone:
            raise serializers.ValidationError("Target must be a milestone task.")
        return value

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        self._validate_date_ordering(attrs)
        self._validate_state_edit_locks(attrs)
        self._validate_scheduler_field_permissions(attrs)
        return attrs

    def _validate_date_ordering(self, attrs: dict[str, Any]) -> None:
        """Reject a finish_date that is not strictly after start_date."""
        start = attrs.get("start_date") or (self.instance.start_date if self.instance else None)
        finish = attrs.get("finish_date") or (self.instance.finish_date if self.instance else None)
        if start and finish and finish <= start:
            raise serializers.ValidationError(
                {"finish_date": "finish_date must be after start_date."}
            )

    def _validate_state_edit_locks(self, attrs: dict[str, Any]) -> None:
        """Enforce the state-based field locks (ADR-0073).

        - Only PLANNED sprints accept name/goal/date edits via PATCH. capacity_points
          is intentionally excluded — a PM/SM may revise the team's points ceiling
          mid-sprint as the team changes (PTO, joiners); it locks only on close/cancel.
        - capacity_points and wip_limit (#546) stay revisable mid-sprint (PLANNED +
          ACTIVE) and lock once the sprint is COMPLETED or CANCELLED — the snapshot is
          the historical record at that point.
        """
        if not self.instance:
            return
        self._enforce_planned_only_edits(attrs)
        self._enforce_closed_capacity_lock(attrs)

    def _enforce_planned_only_edits(self, attrs: dict[str, Any]) -> None:
        """Reject name/goal/date edits on a non-PLANNED sprint (ADR-0073)."""
        if self.instance and self.instance.state != SprintState.PLANNED:
            mutating = {k for k in attrs if k in {"name", "goal", "start_date", "finish_date"}}
            if mutating:
                raise serializers.ValidationError(
                    f"Sprint is {self.instance.state}; cannot modify {sorted(mutating)}."
                )

    def _enforce_closed_capacity_lock(self, attrs: dict[str, Any]) -> None:
        """Lock capacity_points/wip_limit once the sprint is COMPLETED or CANCELLED."""
        if self.instance and self.instance.state in {
            SprintState.COMPLETED,
            SprintState.CANCELLED,
        }:
            locked = {f for f in ("capacity_points", "wip_limit") if f in attrs}
            if locked:
                raise serializers.ValidationError(
                    {
                        field: f"Sprint is {self.instance.state}; {field} is locked."
                        for field in locked
                    }
                )

    def _validate_scheduler_field_permissions(self, attrs: dict[str, Any]) -> None:
        """Gate the Scrum-Master-owned sprint fields to SCHEDULER+ writes (ADR-0073).

        capacity_points / wip_limit / goal_outcome / exclude_from_velocity are owned
        by the Scrum Master / lead — not per-contributor fields (ADR-0073 sovereignty
        rule). Field-level RBAC: SCHEDULER+ writes only. The viewset's
        IsProjectMemberWrite gate still applies to every other field; this check is
        layered on top for these team-owned fields. NOTE goal_outcome AND
        exclude_from_velocity are SCHEDULER+-gated but deliberately NOT in the
        COMPLETED/CANCELLED lock above — both are *post-close* judgements (the goal
        verdict, and the ADR-0113 decision to keep a setup sprint out of velocity once
        its contamination is apparent) and stay editable after the sprint closes.
        """
        scheduler_fields = {
            f
            for f in ("capacity_points", "wip_limit", "goal_outcome", "exclude_from_velocity")
            if f in attrs
        }
        if not scheduler_fields:
            return
        from trueppm_api.apps.access.models import Role

        request = self.context.get("request")
        user = getattr(request, "user", None) if request else None
        if user is None or not getattr(user, "is_authenticated", False):
            raise serializers.ValidationError(
                dict.fromkeys(scheduler_fields, "Authentication required.")
            )
        membership = self._resolve_scheduler_gate_membership(user)
        if membership is None or membership.role < Role.SCHEDULER:
            raise serializers.ValidationError(
                dict.fromkeys(scheduler_fields, "Only Scheduler+ may set this sprint field.")
            )

    def _resolve_scheduler_gate_membership(self, user: Any) -> Any:
        """Resolve the caller's ProjectMembership for the scheduler-field gate.

        On update the project comes from the instance; on CREATE the project is not
        yet in attrs (perform_create injects it via serializer.save), so resolve it
        from the nested route the ProjectScopedViewSet exposes. Gating only
        ``self.instance is not None`` silently skipped CREATE, letting a Member POST
        scheduler-owned fields (#1093). When no project can be resolved the gate fails
        closed (membership stays None → 400).
        """
        from trueppm_api.apps.access.models import ProjectMembership

        project_id: Any = self.instance.project_id if self.instance is not None else None
        if project_id is None:
            view = self.context.get("view")
            project_id = getattr(view, "kwargs", {}).get("project_pk") if view else None
        if project_id is None:
            return None
        # `is_deleted=False` for the same reason as `_get_caller_role` (#3386): the
        # caller treats a returned row as proof of Scheduler+ access, and revocation
        # is a soft delete against an unconditional (project, user) unique constraint,
        # so without this a revoked Scheduler keeps passing the gate.
        return ProjectMembership.objects.filter(
            project_id=project_id, project__is_deleted=False, user=user, is_deleted=False
        ).first()

    class Meta:
        model = Sprint
        fields = [
            "id",
            "server_version",
            "short_id",
            "short_id_display",
            "qualified_id",
            "project",
            "name",
            "goal",
            "notes",
            "start_date",
            "finish_date",
            "state",
            "target_milestone",
            "target_milestone_detail",
            "milestone_bound_by",
            "milestone_bound_by_name",
            "milestone_bound_at",
            "binding_committed_snapshot",
            "capacity_points",
            "wip_limit",
            "goal_outcome",
            "exclude_from_velocity",
            "committed_points",
            "committed_task_count",
            "completed_points",
            "completed_task_count",
            "completion_ratio_points",
            "completion_ratio_tasks",
            "pending_count",
            "oldest_pending_request_at",
            "pending_slip_count",
            "wip_count",
            "current_points",
            "done_points",
            "current_task_count",
            "done_task_count",
            "activated_at",
            "closed_at",
            "created_by",
            "created_at",
            "updated_at",
        ]
        # ADR-0106 §1: provenance is written only by the promote/unbind
        # endpoints — never via PATCH — so the FK ⇔ provenance invariant holds.
        read_only_fields = [
            "id",
            "server_version",
            "short_id",
            "short_id_display",
            "qualified_id",
            "project",
            "state",
            "target_milestone_detail",
            "milestone_bound_by",
            "milestone_bound_by_name",
            "milestone_bound_at",
            "binding_committed_snapshot",
            "committed_points",
            "committed_task_count",
            "completed_points",
            "completed_task_count",
            "completion_ratio_points",
            "completion_ratio_tasks",
            "pending_count",
            "oldest_pending_request_at",
            "pending_slip_count",
            "wip_count",
            "current_points",
            "done_points",
            "current_task_count",
            "done_task_count",
            "activated_at",
            "closed_at",
            "created_by",
            "created_at",
            "updated_at",
        ]


class SprintActivateResponseSerializer(SprintSerializer):
    """200 body of ``POST /sprints/{id}/activate/``: the sprint plus capacity warnings."""

    warnings = serializers.ListField(
        child=serializers.DictField(),
        read_only=True,
        help_text=(
            "Over-capacity warnings at activation, one per over-allocated member "
            "(`type: over_capacity`, `member_id`, `member_name`, `committed_hours`, "
            "`available_hours`, `max_units`, `max_units_source`, "
            "`suggested_commitment_points`). A caller outside the "
            "capacity signal's audience gets one identity-free "
            "`{type: over_capacity, detail_suppressed: true}` entry each instead. "
            "Activation succeeds regardless; empty when nothing is over capacity."
        ),
    )

    class Meta(SprintSerializer.Meta):
        fields = [*SprintSerializer.Meta.fields, "warnings"]
        read_only_fields = [*SprintSerializer.Meta.read_only_fields, "warnings"]


class SprintCadenceRowSerializer(serializers.Serializer[dict[str, Any]]):
    """One proposed iteration in a generated cadence (#2968), preview or committed.

    ``status`` is the idempotency verdict: ``created`` (written by this call),
    ``exists`` (a live sprint already carries this name and was left untouched),
    or ``new`` (a preview row that would be created on commit). ``id`` is always
    present and is ``null`` unless this call created the row.
    """

    name = serializers.CharField(read_only=True)
    start_date = serializers.DateField(read_only=True)
    finish_date = serializers.DateField(read_only=True)
    working_days = serializers.IntegerField(read_only=True)
    non_working_days_skipped = serializers.IntegerField(read_only=True)
    status = serializers.ChoiceField(choices=["new", "exists", "created"], read_only=True)
    id = serializers.UUIDField(read_only=True, allow_null=True)


class SprintCapacityHintSerializer(serializers.Serializer[dict[str, Any]]):
    """The suggested first-iteration points figure — a planning aid, never a cap.

    ``note`` is not decoration: it travels with the number so no client can
    render the suggestion without the sentence that bounds it. ``points`` is
    ``null`` when the team has no closed iteration to draw from — a made-up
    default would be a ceiling invented by the tool (ADR-0073 / ADR-0113). The hint
    is velocity-derived, so a reader outside the velocity audience (ADR-0104) gets
    ``points=null`` with ``basis="suppressed"``.
    """

    points = serializers.IntegerField(read_only=True, allow_null=True)
    basis = serializers.ChoiceField(
        choices=["velocity_average", "no_history", "suppressed"], read_only=True
    )
    sprints_sampled = serializers.IntegerField(read_only=True)
    note = serializers.CharField(read_only=True)


class SprintCadenceEditSerializer(serializers.Serializer[dict[str, Any]]):
    """An operator-edited preview row handed back for commit (#2968).

    The editable-preview half of the contract: once the operator has adjusted a
    name or a boundary, those values are authoritative and the generator's rules
    are not re-applied over them. The calendar read-out and the idempotency
    verdict stay server-computed.
    """

    name = serializers.CharField(max_length=255, allow_blank=False, trim_whitespace=True)
    start_date = serializers.DateField()
    finish_date = serializers.DateField()

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # Strictly after: Sprint.Meta's CheckConstraint is `finish_date > start_date`,
        # so an equal pair would reach the database and raise IntegrityError (500)
        # instead of being refused here as a 400.
        if attrs["finish_date"] <= attrs["start_date"]:
            raise serializers.ValidationError(
                {"finish_date": "finish_date must be after start_date."}
            )
        # The generated path bounds a window through `length_days`; an edited row
        # carries the operator's own dates and needs its own ceiling, or the
        # row-count bound holds while the row-*length* bound does not.
        if (attrs["finish_date"] - attrs["start_date"]).days + 1 > MAX_SPRINT_SPAN_DAYS:
            raise serializers.ValidationError(
                {
                    "finish_date": (
                        f"An iteration may not span more than {MAX_SPRINT_SPAN_DAYS} days."
                    )
                }
            )
        return attrs


class SprintGenerateSerializer(serializers.Serializer[dict[str, Any]]):
    """Request body for ``POST /projects/{id}/sprints/generate/`` (#2968).

    Two mutually exclusive ways to describe the cadence:

    - **generated** — ``count`` + ``start_date`` (+ ``length_days``,
      ``name_pattern``, ``first_index``), laid out against the project calendar;
    - **edited** — an explicit ``sprints`` list, which is what the client posts
      back after the operator has adjusted the preview.

    ``dry_run`` returns the same payload shape while writing nothing, so the
    preview and the commit can never disagree about what will happen.
    """

    count = serializers.IntegerField(
        required=False,
        min_value=1,
        max_value=MAX_GENERATED_SPRINTS,
        help_text=(
            f"How many iterations to lay out (1 to {MAX_GENERATED_SPRINTS}). "
            "Required unless `sprints` is given."
        ),
    )
    start_date = serializers.DateField(
        required=False,
        help_text=(
            "Requested start of the first iteration; snapped forward to a working day. "
            "Required unless `sprints` is given."
        ),
    )
    length_days = serializers.IntegerField(
        required=False,
        default=DEFAULT_SPRINT_LENGTH_DAYS,
        min_value=MIN_SPRINT_LENGTH_DAYS,
        max_value=MAX_SPRINT_LENGTH_DAYS,
        help_text=(
            "Working days per iteration, counted against the project calendar — "
            "not calendar days. A holiday lengthens the window rather than "
            "shrinking the iteration."
        ),
    )
    name_pattern = serializers.CharField(
        required=False,
        default="Sprint {n}",
        max_length=200,
        trim_whitespace=True,
        help_text="Name template. Must contain {n}, replaced by the iteration number.",
    )
    first_index = serializers.IntegerField(
        required=False,
        default=1,
        min_value=1,
        max_value=MAX_FIRST_INDEX,
        help_text="Value substituted for {n} in the first iteration.",
    )
    dry_run = serializers.BooleanField(
        required=False,
        default=False,
        help_text="Compute and return the cadence without writing anything.",
    )
    first_sprint_capacity_points = serializers.IntegerField(
        required=False,
        default=None,
        allow_null=True,
        min_value=0,
        max_value=MAX_CAPACITY_POINTS,
        help_text=(
            "Optional points target stored on the first row of the cadence, and "
            "only when that row is one this call creates — a re-run that skips an "
            "existing first iteration stores it nowhere. Omitted by default: "
            "generation never sets a capacity on its own. SCHEDULER+ only, "
            "matching the field-level gate on Sprint.capacity_points."
        ),
    )
    sprints = SprintCadenceEditSerializer(many=True, required=False)

    def validate_name_pattern(self, value: str) -> str:
        if NAME_TOKEN not in value:
            raise serializers.ValidationError(
                f"name_pattern must contain {NAME_TOKEN} so each iteration gets a distinct name."
            )
        return value

    def validate_sprints(self, value: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if not value:
            raise serializers.ValidationError("sprints must not be empty when provided.")
        if len(value) > MAX_GENERATED_SPRINTS:
            raise serializers.ValidationError(
                f"At most {MAX_GENERATED_SPRINTS} iterations may be generated in one call."
            )
        names = [row["name"] for row in value]
        if len(set(names)) != len(names):
            # Duplicates inside one payload would defeat the name-based
            # idempotency guarantee: the first insert makes the second a
            # collision the caller never asked for.
            raise serializers.ValidationError("Each iteration in sprints must have a unique name.")
        return value

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        self._validate_shape(attrs)
        self._validate_generated_names(attrs)
        self._validate_capacity_field_permission(attrs)
        return attrs

    def _validate_shape(self, attrs: dict[str, Any]) -> None:
        """Require either an explicit ``sprints`` list or ``count`` + ``start_date``."""
        if attrs.get("sprints"):
            return
        missing = {
            field: "This field is required unless `sprints` is provided."
            for field in ("count", "start_date")
            if attrs.get(field) is None
        }
        if missing:
            raise serializers.ValidationError(missing)

    def _validate_generated_names(self, attrs: dict[str, Any]) -> None:
        """Reject a pattern whose rendered names would exceed the model's 255 chars."""
        if attrs.get("sprints"):
            return
        last = render_sprint_name(attrs["name_pattern"], attrs["first_index"] + attrs["count"] - 1)
        if len(last) > 255:
            raise serializers.ValidationError(
                {"name_pattern": "Rendered iteration names must be 255 characters or fewer."}
            )

    def _validate_capacity_field_permission(self, attrs: dict[str, Any]) -> None:
        """Field-level SCHEDULER+ gate on ``first_sprint_capacity_points`` (ADR-0073).

        The endpoint itself sits at Member+ — every row it writes is exactly what
        ``POST /sprints/`` writes, so escalating the whole call would only mean a
        team member can build a cadence by hand but not with the tool built for
        it. ``capacity_points`` is the one field that carries a *higher* gate on
        the single-create path (``SprintSerializer._validate_scheduler_field_permissions``),
        and re-checking it here is what stops the bulk route from becoming a way
        around it.
        """
        if attrs.get("first_sprint_capacity_points") is None:
            return
        from trueppm_api.apps.access.models import ProjectMembership, Role

        request = self.context.get("request")
        user = getattr(request, "user", None) if request else None
        view = self.context.get("view")
        project_id = getattr(view, "kwargs", {}).get("project_pk") if view else None
        if user is None or not getattr(user, "is_authenticated", False) or project_id is None:
            # Fails closed, exactly as the single-create gate does.
            raise serializers.ValidationError(
                {"first_sprint_capacity_points": "Authentication required."}
            )
        membership = ProjectMembership.objects.filter(
            project_id=project_id, project__is_deleted=False, user=user, is_deleted=False
        ).first()
        if membership is None or membership.role < Role.SCHEDULER:
            raise serializers.ValidationError(
                {"first_sprint_capacity_points": ("Only Scheduler+ may set this sprint field.")}
            )


class SprintGenerateResponseSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``POST /projects/{id}/sprints/generate/`` (#2968).

    Identical in shape whether ``dry_run`` was true or false — the preview is the
    commit's own output with nothing written, which is what makes "what you saw
    is what you got" checkable rather than asserted.
    """

    dry_run = serializers.BooleanField(read_only=True)
    sprints = SprintCadenceRowSerializer(many=True, read_only=True)
    created_count = serializers.IntegerField(read_only=True)
    skipped_count = serializers.IntegerField(read_only=True)
    capacity_hint = SprintCapacityHintSerializer(read_only=True)


class SprintBurnSnapshotSerializer(serializers.ModelSerializer[SprintBurnSnapshot]):
    """Read-only serializer for a single burn snapshot row."""

    class Meta:
        model = SprintBurnSnapshot
        fields = [
            "snapshot_date",
            "remaining_points",
            "remaining_task_count",
            "completed_points",
            "completed_task_count",
            "scope_change_points",
            "scope_change_task_count",
        ]
        read_only_fields = fields


class SprintBurndownSerializer(serializers.Serializer[dict[str, Any]]):
    """Composite payload for ``GET /api/sprints/{id}/burndown/``.

    Returns the sprint metadata, the actual burn snapshots, and the
    server-computed burn pace (#984): ``burn_status`` (ahead / on_track / behind
    / no_data), signed ``trend_points`` (positive = ahead of ideal), and
    ``projected_finish_date``. The chart's ideal line is still drawn client-side
    from ``committed_points`` + the date range (ADR-0037 Q4), but the pace
    verdict is now a first-class server fact so MCP/mobile don't re-derive it.
    """

    sprint = SprintSerializer(read_only=True)
    snapshots = SprintBurnSnapshotSerializer(many=True, read_only=True)
    burn_status = serializers.CharField(read_only=True)
    burn_status_reason = serializers.ChoiceField(
        choices=BURN_STATUS_REASON_CHOICES,
        read_only=True,
        allow_null=True,
        help_text=(
            "Why burn_status is no_data (rule 119): no_commitment when the sprint "
            "committed no points at activation, no_snapshots when no burn snapshot "
            "exists yet. Null whenever a pace was computed."
        ),
    )
    trend_points = serializers.IntegerField(read_only=True, allow_null=True)
    projected_finish_date = serializers.DateField(read_only=True, allow_null=True)
    # ADR-1314 amendment (#4778): this endpoint owns the sprint burn figures.
    as_of = serializers.DateTimeField(
        read_only=True,
        help_text=(
            "When the server computed this payload. The pace is measured against "
            "today's point on the ideal line, so it ages even when no snapshot changes."
        ),
    )
    definitions = definitions_field_by_field("SprintBurndownDefinitions", SPRINT_BURNDOWN_DEFINED)


class SprintCapacityMemberSerializer(serializers.Serializer[dict[str, Any]]):
    """One assigned member's row in :func:`services.capacity_summary` (#228, #3652)."""

    member_id = serializers.UUIDField(read_only=True)
    member_name = serializers.CharField(read_only=True)
    initials = serializers.CharField(read_only=True)
    resource_kind = serializers.ChoiceField(choices=ResourceKind.choices, read_only=True)
    max_units = DecimalStringField(read_only=True)
    max_units_source = max_units_source_field()
    working_days = serializers.IntegerField(
        read_only=True,
        help_text=(
            "The sprint's working days on this resource's own calendar, or on the "
            "project's when it has none."
        ),
    )
    hours_per_day = serializers.FloatField(
        read_only=True, help_text="Hours in a working day, from the same calendar."
    )
    committed_hours = serializers.FloatField(read_only=True)
    available_hours = serializers.FloatField(
        read_only=True,
        help_text=(
            "This member's `max_units` x `working_days` x `hours_per_day`. When a dated "
            "availability baseline starts or ends inside the sprint, `max_units` is the "
            "lowest day's and these hours are summed day by day."
        ),
    )
    ratio = serializers.FloatField(read_only=True)
    is_over = serializers.BooleanField(read_only=True)


class SprintCapacityTotalsSerializer(serializers.Serializer[dict[str, Any]]):
    """Aggregate totals block in :func:`services.capacity_summary` (#228, #3652)."""

    committed_hours = serializers.FloatField(read_only=True)
    available_hours = serializers.FloatField(read_only=True)
    ratio = serializers.FloatField(read_only=True)
    buffer_hours = serializers.FloatField(read_only=True)
    # `label` shadows `Field.label` (DRF's own base attribute), hence the ignore —
    # same shape as the `fields`/DictField conflict in bulk_settings.py.
    label = serializers.ChoiceField(  # type: ignore[assignment]
        choices=["on_track", "at_risk", "over_capacity"], read_only=True
    )
    pto_days = serializers.IntegerField(
        read_only=True, help_text="Always 0 today — placeholder until a time-off model lands."
    )


class SprintCapacitySerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/sprints/{id}/capacity/`` (#228, #3652).

    Matches :func:`trueppm_api.apps.projects.services.capacity_summary` exactly —
    every assigned member (not only over-allocated ones) plus aggregate totals.
    """

    members = SprintCapacityMemberSerializer(many=True, read_only=True)
    totals = SprintCapacityTotalsSerializer(read_only=True)
    working_days = serializers.IntegerField(read_only=True)
    hours_per_day = serializers.FloatField(read_only=True)
    capacity_suppressed = serializers.BooleanField(
        read_only=True,
        help_text=(
            "True when the requester is outside the project's `capacity` signal "
            "audience (ADR-0104): `members` is then empty and only `totals` is real."
        ),
    )
    # ADR-1314 / #4777: sprint capacity is its own figure, not a person's load
    # across projects (that is GET /me/people-load/). Named and dated so the two
    # cannot be read as one.
    as_of = serializers.DateTimeField(read_only=True, help_text="When the server computed this.")
    definitions = definitions_field_by_field("SprintCapacityDefinitions", SPRINT_CAPACITY_DEFINED)


@extend_schema_serializer(component_name="BlockedUserRef")
class _BlockedUserRefSerializer(serializers.Serializer[dict[str, Any]]):
    """``{id, username}`` reference used by the blocked-task roll-ups (#1134, #3652)."""

    id = serializers.CharField(read_only=True)
    username = serializers.CharField(read_only=True)


@extend_schema_serializer(component_name="BlockingTaskRef")
class _BlockingTaskRefSerializer(serializers.Serializer[dict[str, Any]]):
    """Soft ``blocking_task`` link used by the blocked-task roll-ups (#1134, #3652)."""

    id = serializers.UUIDField(read_only=True)
    short_id = serializers.CharField(read_only=True)
    qualified_id = serializers.CharField(read_only=True)
    title = serializers.CharField(read_only=True)


class BlockedTaskRowSerializer(serializers.Serializer[dict[str, Any]]):
    """One row of a blocked-task roll-up (:func:`blocker_services._blocked_row`, #3652).

    Reason text is deliberately never included (ADR-0124 §4) — see the builder's
    docstring. Shared by the sprint- and project-scoped roll-ups since both call
    the same row builder.
    """

    task_id = serializers.UUIDField(read_only=True)
    task_short_id = serializers.CharField(read_only=True)
    task_qualified_id = serializers.CharField(read_only=True)
    title = serializers.CharField(read_only=True)
    assignee = _BlockedUserRefSerializer(read_only=True, allow_null=True)
    blocker_type = serializers.CharField(read_only=True, allow_null=True)
    blocked_since = serializers.DateTimeField(read_only=True, allow_null=True)
    blocked_age_seconds = serializers.IntegerField(read_only=True, allow_null=True)
    blocked_by = _BlockedUserRefSerializer(read_only=True, allow_null=True)
    blocking_task = _BlockingTaskRefSerializer(read_only=True, allow_null=True)


class SprintBlockedRollupSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/sprints/{id}/blocked/`` (#1134/#1157, #3652).

    Matches :func:`trueppm_api.apps.projects.blocker_services.sprint_blocked_rollup`.
    """

    sprint_id = serializers.UUIDField(read_only=True)
    count = serializers.IntegerField(read_only=True)
    blocked = BlockedTaskRowSerializer(many=True, read_only=True)
    truncated = serializers.BooleanField(read_only=True)


class IncomingCarryoverTaskSerializer(serializers.Serializer[dict[str, Any]]):
    """One rolled-forward task row in :func:`services.incoming_carryover` (#865, #3652)."""

    id = serializers.UUIDField(read_only=True, allow_null=True)
    short_id = serializers.CharField(read_only=True)
    short_id_display = serializers.CharField(read_only=True)
    qualified_id = serializers.CharField(read_only=True)
    name = serializers.CharField(read_only=True)
    story_points = serializers.IntegerField(read_only=True, allow_null=True)
    # The live task's type, so a client can count an epic as zero points (#1781, #5399).
    # Null when the task was hard-deleted: the outcome snapshot stores no type.
    type = serializers.CharField(read_only=True, allow_null=True)
    pulled_in_to_current = serializers.BooleanField(read_only=True)


class IncomingCarryoverPriorSprintSerializer(serializers.Serializer[dict[str, Any]]):
    """The prior-sprint summary block in :func:`services.incoming_carryover` (#3652)."""

    id = serializers.UUIDField(read_only=True)
    short_id_display = serializers.CharField(read_only=True)
    qualified_id = serializers.CharField(read_only=True)
    name = serializers.CharField(read_only=True)
    start_date = serializers.DateField(read_only=True)
    finish_date = serializers.DateField(read_only=True)


class IncomingCarryoverSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/sprints/{id}/incoming_carryover/`` (ADR-0094 §3, #3652).

    ``prior_sprint`` is null and ``tasks`` is empty when there is no prior
    closed sprint — see :func:`services.incoming_carryover`.
    """

    prior_sprint = IncomingCarryoverPriorSprintSerializer(read_only=True, allow_null=True)
    tasks = IncomingCarryoverTaskSerializer(many=True, read_only=True)


class SprintScopeChangeEventSerializer(serializers.Serializer[dict[str, Any]]):
    """One audit row in :func:`services.sprint_scope_change_payload`'s ``events`` list (#3652).

    Distinct from ``SprintScopeChangeSerializer`` (the accept/reject action's row
    shape): this audit read adds ``story_points``/``added_by_name`` and omits
    ``task``/``sprint``, matching the dict the service actually builds.
    """

    id = serializers.UUIDField(read_only=True)
    item_name = serializers.CharField(read_only=True)
    story_points = serializers.IntegerField(read_only=True, allow_null=True)
    added_by_name = serializers.CharField(read_only=True, allow_null=True)
    added_at = serializers.DateTimeField(read_only=True)
    goal_impact = serializers.BooleanField(read_only=True)
    status = serializers.ChoiceField(choices=ScopeChangeStatus.choices, read_only=True)
    # ADR-1485 D1: ``injection`` (counted in the summary) or ``slip`` (a proposed
    # date move on committed work; listed so it stays visible and decidable, never
    # counted as scope). ``proposed_*`` and ``decision_reason`` are set on slips.
    # #5282: ``removal`` — a committed task left the sprint; ``recorded`` (notify-only)
    # or ``reverted`` (undone), never decidable.
    kind = serializers.ChoiceField(choices=ScopeChangeKind.choices, read_only=True)
    points = serializers.IntegerField(
        read_only=True,
        allow_null=True,
        help_text="The task's story points when the row was written; display only.",
    )
    task_id = serializers.UUIDField(read_only=True)
    task_qualified_id = serializers.CharField(
        read_only=True,
        allow_null=True,
        help_text="The task's citable reference (``PLAT-T-10``); null with no task.",
    )
    proposed_start = serializers.DateField(read_only=True, allow_null=True)
    proposed_finish = serializers.DateField(read_only=True, allow_null=True)
    sprint_finish_date = serializers.DateField(
        read_only=True, allow_null=True, help_text="Slips only: the sprint's end date."
    )
    current_start = serializers.DateField(
        read_only=True,
        allow_null=True,
        help_text="Slips only: the task's planned start now (not when it was proposed).",
    )
    current_finish = serializers.DateField(
        read_only=True,
        allow_null=True,
        help_text="Slips only: the task's finish now; null once the task is finished.",
    )
    batch_id = serializers.UUIDField(read_only=True, allow_null=True)
    reason = serializers.CharField(read_only=True, help_text="The requester's reason, or empty.")
    decided_by_name = serializers.CharField(
        read_only=True,
        allow_null=True,
        help_text="Who decided; null while pending or when the system closed the row.",
    )
    decided_at = serializers.DateTimeField(read_only=True, allow_null=True)
    decided_via = serializers.ChoiceField(
        choices=ScopeDecisionAuthority.choices,
        read_only=True,
        allow_null=True,
        help_text=(
            "The capacity the decider acted in, stored when they decided: `team` (Scrum "
            "Master or Product Owner) or `admin_override` (Admin or Owner holding neither). "
            "Null means not known: undecided, closed by the system, decided before this "
            "was recorded, or rejected at sprint close by a person who could no longer "
            "decide scope when the close ran. Never read null as either kind."
        ),
    )
    decision_reason = serializers.CharField(read_only=True)


class SprintScopeChangeSummarySerializer(serializers.Serializer[dict[str, Any]]):
    """The ``summary`` block in :func:`services.sprint_scope_change_payload` (#543/#550, #3652)."""

    points_added = serializers.IntegerField(read_only=True)
    points_removed = serializers.IntegerField(read_only=True)
    added_mid_sprint_count = serializers.IntegerField(read_only=True)
    pending_slip_count = serializers.IntegerField(
        read_only=True, help_text="Commitment slips waiting for a decision."
    )
    total = serializers.IntegerField(read_only=True)


class SprintScopeChangePayloadSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/sprints/{id}/scope-changes/`` (#543/#550, #3652)."""

    summary = SprintScopeChangeSummarySerializer(read_only=True)
    events = SprintScopeChangeEventSerializer(many=True, read_only=True)


class SprintPulsePointSerializer(serializers.Serializer[dict[str, Any]]):
    """One sprint's aggregate point in :func:`retro_board_services.pulse_trend` (#3652)."""

    sprint_id = serializers.UUIDField(read_only=True)
    sprint_name = serializers.CharField(read_only=True)
    avg_mood = serializers.FloatField(read_only=True, allow_null=True)
    avg_energy = serializers.FloatField(read_only=True, allow_null=True)
    avg_confidence = serializers.FloatField(read_only=True, allow_null=True)
    response_count = serializers.IntegerField(read_only=True)


class SprintPulseMineSerializer(serializers.Serializer[dict[str, Any]]):
    """The requester's own current pulse, echoed in ``pulse_trend`` (#3652)."""

    mood = serializers.IntegerField(read_only=True)
    energy = serializers.IntegerField(read_only=True)
    confidence = serializers.IntegerField(read_only=True)


class SprintPulseTrendSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/sprints/{id}/pulse-trend/`` (ADR-0104/ADR-0117 §5, #3652).

    ``gated: true`` is the **entire** body for a reader outside the ``pulse``
    signal's audience — no count, no points (ADR-0104 §2.3) — so every field
    below ``gated`` is ``required=False``: they are never present on that branch.
    """

    gated = serializers.BooleanField(read_only=True)
    points = SprintPulsePointSerializer(many=True, read_only=True, required=False)
    energy_declining = serializers.BooleanField(read_only=True, required=False)
    my_response = SprintPulseMineSerializer(read_only=True, required=False, allow_null=True)


class RetroBoardColumnSerializer(serializers.Serializer[dict[str, Any]]):
    """One fixed retro-board column definition (ADR-0117 §1, #3652)."""

    key = serializers.CharField(read_only=True)
    label = serializers.CharField(read_only=True)  # type: ignore[assignment]


class SprintReorderResultSerializer(serializers.Serializer[dict[str, Any]]):
    """``{"updated": <count>}`` — shared response shape for the sprint reorder actions (#3652).

    Used by ``POST .../reorder/`` and ``POST .../demo-list/reorder/``, both of
    which write a dense rank column under a row lock and report how many rows
    changed. A ``409`` on either path instead returns
    ``{"detail": ..., "conflicts": [...]}`` when the target set changed
    concurrently — declared separately on each view.
    """

    updated = serializers.IntegerField(read_only=True)


class RetroActionItemPromotedTaskSerializer(serializers.Serializer[dict[str, Any]]):
    """``{"task": <Task>}`` — response for promoting/pulling a retro action item
    into a backlog task or a planned sprint (ADR-0071 §2/§4b, #3652).

    Shared by ``POST .../retrospective/action-items/promote`` (201) and
    ``POST .../retrospective/action-items/pull-to-sprint`` (200) — both return the
    same created/reassigned task under the same ``task`` key.
    """

    task = TaskSerializer(read_only=True)


class RetroActionItemPulledTaskSerializer(RetroActionItemPromotedTaskSerializer):
    """The pull-to-sprint 200: the task, plus the optional ADR-0101 ``warnings``.

    ``warnings`` carries the warn-level guardrail rules the assignment tripped, in
    the same ``{rule, detail}`` shape as a task update. Absent on a clean pull.
    """

    warnings = serializers.ListField(
        child=TaskWriteWarningSerializer(),
        required=False,
        help_text="Warn-level sprint-composition guardrails the pull tripped.",
    )


class DidntShipItemSerializer(serializers.Serializer[dict[str, Any]]):
    """One task that was in the sprint at close but didn't complete (#985).

    ``story_points`` is nulled for readers below the velocity audience (ADR-0104
    side-channel guard). ``disposition`` is null for a provisional (not-yet-closed)
    sprint, where the carry/drop decision hasn't been made.
    """

    task_id = serializers.UUIDField(allow_null=True)
    task_short_id = serializers.CharField()
    task_qualified_id = serializers.CharField(
        help_text="The task's citable reference (``PLAT-T-10``), decoded from the snapshot."
    )
    task_title = serializers.CharField()
    story_points = serializers.IntegerField(allow_null=True)
    final_status = serializers.CharField()
    disposition = serializers.ChoiceField(choices=SprintTaskDisposition.choices, allow_null=True)
    next_sprint_id = serializers.UUIDField(allow_null=True)
    next_sprint_name = serializers.CharField(allow_null=True)
    was_pending = serializers.BooleanField()


class MilestoneSlipSerializer(serializers.Serializer[dict[str, Any]]):
    """Realized schedule slip of the bound milestone vs its active baseline (#1098).

    A schedule fact (not velocity-private), so it is never ADR-0104-gated. Present
    only on a CLOSED sprint bound to a milestone with a computable forecast and a
    baselined finish; null otherwise. ``slip_days`` is positive when late. ``basis``
    is ``"actual"`` once the milestone has actually finished, else ``"forecast"``.
    """

    milestone_id = serializers.UUIDField()
    milestone_name = serializers.CharField()
    milestone_short_id = serializers.CharField(allow_blank=True)
    milestone_qualified_id = serializers.CharField(
        allow_blank=True, help_text="The milestone's citable reference (``PLAT-T-10``)."
    )
    slip_days = serializers.IntegerField()
    baseline_finish = serializers.DateField()
    forecast_finish = serializers.DateField()
    basis = serializers.ChoiceField(choices=["actual", "forecast"])


class SprintCommitmentSerializer(serializers.Serializer[dict[str, Any]]):
    """Commitment aggregates of ``SprintOutcome.commitment`` (``_commitment_block``)."""

    committed_points = serializers.IntegerField(allow_null=True)
    committed_task_count = serializers.IntegerField(allow_null=True)
    completed_points = serializers.IntegerField(allow_null=True)
    completed_task_count = serializers.IntegerField(allow_null=True)
    completion_ratio_points = serializers.FloatField(allow_null=True)
    completion_ratio_tasks = serializers.FloatField(allow_null=True)


class SprintOutcomeVelocitySerializer(serializers.Serializer[dict[str, Any]]):
    """Velocity delta + burn status of ``SprintOutcome.velocity`` (``_velocity_block``)."""

    completed_points = serializers.IntegerField(allow_null=True)
    velocity_delta_points = serializers.IntegerField(allow_null=True)
    rolling_avg_points = serializers.FloatField(allow_null=True)
    burn_status = serializers.CharField()
    burn_status_reason = serializers.CharField(allow_null=True)
    trend_points = serializers.IntegerField(allow_null=True)
    projected_finish_date = serializers.CharField(allow_null=True)
    definitions = definitions_field(
        "SprintOutcomeVelocityDefinitions",
        ["burn_status", "trend_points", "projected_finish_date"],
    )


class SprintDidntShipSummarySerializer(serializers.Serializer[dict[str, Any]]):
    """Carried/dropped counts and gated point totals (``_didnt_ship_summary``)."""

    carried_count = serializers.IntegerField()
    carried_points = serializers.IntegerField(allow_null=True)
    dropped_count = serializers.IntegerField()
    dropped_points = serializers.IntegerField(allow_null=True)


class SprintOutcomeRetroSummarySerializer(serializers.Serializer[dict[str, Any]]):
    """Retro counts of ``SprintOutcome.retro_summary`` (``_retro_summary_block``)."""

    retro_id = serializers.UUIDField()
    action_item_count = serializers.IntegerField()
    has_notes = serializers.BooleanField()


class SprintReviewAcceptanceSerializer(serializers.Serializer[dict[str, Any]]):
    """Met/total acceptance criteria of a shipped story."""

    met = serializers.IntegerField()
    total = serializers.IntegerField()


class SprintReviewShippedSerializer(serializers.Serializer[dict[str, Any]]):
    """One shipped/demo-candidate row of the sprint review (``_shipped_entry``)."""

    outcome_id = serializers.UUIDField(allow_null=True)
    task_id = serializers.UUIDField(allow_null=True)
    task_short_id = serializers.CharField()
    task_qualified_id = serializers.CharField()
    task_title = serializers.CharField()
    story_points = serializers.IntegerField(allow_null=True)
    acceptance = SprintReviewAcceptanceSerializer()
    unmet_criteria = serializers.ListField(
        child=serializers.DictField(child=serializers.CharField(allow_null=True)),
        help_text="The unmet acceptance criteria (names only); empty when fully accepted.",
    )
    review_note = serializers.CharField(allow_null=True, allow_blank=True)
    flagged_to_backlog = serializers.BooleanField()
    demo_ready = serializers.BooleanField()
    demo_order = serializers.IntegerField(allow_null=True)
    presenter = serializers.CharField(allow_null=True, allow_blank=True)


class SprintReviewCommitmentSerializer(serializers.Serializer[dict[str, Any]]):
    """Committed-at-planning -> shipped count delta of the sprint review."""

    committed_count = serializers.IntegerField(allow_null=True)
    shipped_count = serializers.IntegerField()
    carried_count = serializers.IntegerField(allow_null=True)


class SprintReviewSerializer(serializers.Serializer[dict[str, Any]]):
    """Accepted-vs-not breakdown and demo list (``_sprint_review_block``, ADR-0118)."""

    accepted_count = serializers.IntegerField()
    not_accepted_count = serializers.IntegerField()
    no_criteria_count = serializers.IntegerField()
    accepted_points = serializers.IntegerField(allow_null=True)
    not_accepted_points = serializers.IntegerField(allow_null=True)
    shipped = SprintReviewShippedSerializer(many=True)
    demo_list = serializers.ListField(child=serializers.CharField())
    commitment = SprintReviewCommitmentSerializer()


class SprintOutcomeSerializer(serializers.Serializer[dict[str, Any]]):
    """Consolidated sprint-review read (#985, ADR-0176 §3) for
    ``GET /api/sprints/{id}/outcome/``.

    The single surface the #567 review UI and the MCP adapter bind to —
    commitment aggregates, goal verdict (#983), velocity delta + burn status
    (#984, ADR-0104 gated, null when suppressed), the closing membership /
    "didn't ship" list (#982), and a retro summary. ``provisional`` is true for
    ACTIVE/PLANNED (live, not snapshotted); ``outcome_recorded`` is false for
    sprints closed before the membership snapshot shipped.
    """

    sprint_id = serializers.UUIDField()
    state = serializers.CharField()
    provisional = serializers.BooleanField()
    outcome_recorded = serializers.BooleanField()
    name = serializers.CharField()
    start_date = serializers.DateField()
    finish_date = serializers.DateField()
    closed_at = serializers.DateTimeField(allow_null=True)
    goal = serializers.CharField(allow_blank=True)
    goal_outcome = serializers.CharField(allow_null=True)
    commitment = SprintCommitmentSerializer()
    velocity = SprintOutcomeVelocitySerializer(allow_null=True)
    didnt_ship = DidntShipItemSerializer(many=True)
    didnt_ship_summary = SprintDidntShipSummarySerializer()
    retro_summary = SprintOutcomeRetroSummarySerializer(allow_null=True)
    # ADR-0118 (#924): accepted-vs-not breakdown (counts always; *_points ADR-0104
    # gated), the shipped stories with acceptance + demo flag, and the team's demo
    # list. DictField (like commitment/velocity) — shape per ``_sprint_review_block``.
    review = SprintReviewSerializer()
    milestone_slip = MilestoneSlipSerializer(allow_null=True)


class SprintBlockerSummarySerializer(serializers.Serializer[dict[str, Any]]):
    """New-blocker counts split by kind (ADR-0124)."""

    impediment = serializers.IntegerField()
    paused = serializers.IntegerField()


class SprintBurndownDeltaSerializer(serializers.Serializer[dict[str, Any]]):
    """Burndown swing between the two most recent daily snapshots (``_burndown_delta``)."""

    prior_date = serializers.CharField()
    prior_remaining = serializers.IntegerField()
    current_date = serializers.CharField()
    current_remaining = serializers.IntegerField()
    remaining_delta = serializers.IntegerField()
    completed_delta = serializers.IntegerField()


class SprintActorAggregateSerializer(serializers.Serializer[dict[str, Any]]):
    """Team totals across active actors; counts only, never durations."""

    moved = serializers.IntegerField()
    completed = serializers.IntegerField()
    added = serializers.IntegerField()
    blocked = serializers.IntegerField()


class SprintLoadSerializer(serializers.Serializer[dict[str, Any]]):
    """Committed vs current load (``_sprint_load``); points null below the velocity audience."""

    committed_points = serializers.IntegerField(allow_null=True)
    current_points = serializers.IntegerField(allow_null=True)
    delta_points = serializers.IntegerField(allow_null=True)
    pct_loaded = serializers.FloatField(allow_null=True)


class SprintDailyDeltaSerializer(serializers.Serializer[dict[str, Any]]):
    """Team standup "what changed since yesterday" read (#925, ADR-0121).

    Server-computed from existing data (HistoricalTask status moves, SprintScopeChange
    injections, SprintBurnSnapshot swing) — no model. Status-level only; the per-actor
    rollup is counts, never durations or edit-counts (Morgan's surveillance hard-NO).
    Team-private by membership (PMO is a non-member → denied). Shape per
    ``services.sprint_daily_delta``; DictField children keep it additive + MCP-flat.
    """

    sprint_id = serializers.UUIDField()
    since = serializers.DateTimeField()
    until = serializers.DateTimeField()
    task_changes = serializers.ListField(child=serializers.DictField())
    # scope_added items carry story_points (velocity-gated, #1127) and an epic
    # {id, name} grouping label (null when ungrouped) alongside the base shape.
    scope_added = serializers.ListField(child=serializers.DictField())
    # new_blockers items carry blocker_type + blocked_age_seconds + kind
    # ("impediment" | "paused") — ADR-0124 #1125 — and NEVER the free-text reason.
    new_blockers = serializers.ListField(child=serializers.DictField())
    # ADR-0124 (#1125): {"impediment": n, "paused": m} count headline for the split.
    blocker_summary = SprintBlockerSummarySerializer()
    burndown_delta = SprintBurndownDeltaSerializer(allow_null=True)
    # per_actor is empty for a Viewer-role reader (#1126, ADR-0119) — they get
    # actor_aggregate team totals only. Member+ get both.
    per_actor = serializers.ListField(child=serializers.DictField())
    actor_aggregate = SprintActorAggregateSerializer()
    # sprint_load point figures are velocity-gated (#1127, ADR-0104): null for a
    # below-audience reader.
    sprint_load = SprintLoadSerializer()


def task_descendants(task: Any) -> Any:
    """Non-deleted tasks nested under ``task`` in the WBS (ltree ``<@``, GiST-indexed)."""
    from trueppm_api.apps.projects.models import Task as TaskModel

    if not task.wbs_path:
        return TaskModel.objects.none()
    return TaskModel.objects.filter(
        project_id=task.project_id,
        is_deleted=False,
        wbs_path__descendant=str(task.wbs_path),
    ).exclude(pk=task.pk)


def is_phase_task(task: Any) -> bool:
    """True for a non-subtask task with >= 1 structural (non-subtask) child.

    The single definition of the unconditional ``phase_in_sprint`` rule (ADR-0293):
    ``TaskSerializer._evaluate_task_guardrails`` computes its hard block through this
    function, and the seed replay calls it too, so the two cannot drift. A parent whose
    only children are ``is_subtask=True`` is not a phase.
    """
    return not task.is_subtask and task_descendants(task).filter(is_subtask=False).exists()


@extend_schema_serializer(component_name="SprintClose")
class SprintCloseRequestSerializer(serializers.Serializer[dict[str, Any]]):
    """Validate the body for ``POST /api/sprints/{id}/close/``."""

    carry_over_to = serializers.CharField(default="backlog")
    # ADR-0102 §7: how to dispose of tasks still pending acceptance at close.
    # 'carry' (default) keeps them pending in the carry-over target; 'reject'
    # removes them from the sprint. Closing is never blocked by pending items.
    pending_disposition = serializers.ChoiceField(choices=["carry", "reject"], default="carry")

    def validate_carry_over_to(self, value: str) -> str:
        if value in {"backlog", "none"}:
            return value
        # Must be a UUID string referencing another sprint in the same project.
        try:
            uuid.UUID(value)
        except (TypeError, ValueError) as exc:
            raise serializers.ValidationError(
                "carry_over_to must be 'backlog', 'none', or a sprint UUID."
            ) from exc
        return value


class CarryOverWarningSerializer(serializers.Serializer[Any]):
    """One ADR-0101 guardrail verdict from a sprint close's carry-over (#5401).

    ``blocked`` rows stayed in the closed sprint; the rest carried with a warning.
    Keys mirror what ``services.apply_carry_over`` writes into ``warnings_out``.
    """

    task_id = serializers.UUIDField(read_only=True)
    task_qualified_id = serializers.CharField(
        read_only=True,
        allow_null=True,
        help_text="The task's citable reference (``PLAT-T-10``); null on older close requests.",
    )
    task_name = serializers.CharField(read_only=True)
    rule = serializers.CharField(read_only=True)
    detail = serializers.CharField(read_only=True)
    blocked = serializers.BooleanField(read_only=True)


class SprintCloseRequestStateSerializer(serializers.Serializer[Any]):
    """Read shape for ``GET /api/v1/sprints/{id}/close-request/`` (#2894).

    ``POST /sprints/{id}/close/`` returns 202 with a ``request_id`` and its
    docstring told the frontend to poll — but there was no read route, so the id
    referred to nothing and a failed close surfaced nowhere: the user saw a
    sprint that never closed and no error.

    ``terminal`` is the field a client should branch on rather than re-deriving
    the rule: a FAILED row may still be retried by the drain, so FAILED alone
    does not mean "give up". Null ``next_attempt_at`` on a FAILED row is what
    marks it abandoned, and ``terminal`` is exactly that condition named.

    ``error_message`` is **role-gated**. The stored value is a raw
    ``str(exc)[:1000]`` off an arbitrary exception — the same shape carried by
    ``ImportJob``/``ExportJob``'s ``error_detail`` — and a database or broker
    failure puts internal hostnames, container IPs, DB usernames, constraint and
    column names, or SQL fragments in it. Django's production 500 handler exists
    to suppress exactly that. The sibling surface for this pattern
    (``ProjectViewSet.export_jobs``) is gated at ``IsProjectAdmin``, so serving
    the raw text to Viewer+ here would widen the audience for it rather than
    follow the house pattern. Below Admin the field carries a fixed summary
    instead: everyone still learns the close failed and whether it will be
    retried, which is the whole point of the endpoint, without the operational
    detail riding along.
    """

    id = serializers.UUIDField(read_only=True)
    sprint = serializers.UUIDField(source="sprint_id", read_only=True)
    status = serializers.CharField(read_only=True)
    attempt_count = serializers.IntegerField(read_only=True)
    # Unconditional, unlike error_message: a structural cause the server already
    # knows carries no operational detail, and withholding it would leave every
    # non-Admin reader — human or agent — with a verdict and no derivation.
    failure_reason = serializers.CharField(read_only=True)
    error_message = serializers.SerializerMethodField()
    requested_at = serializers.DateTimeField(read_only=True)
    started_at = serializers.DateTimeField(read_only=True, allow_null=True)
    completed_at = serializers.DateTimeField(read_only=True, allow_null=True)
    next_attempt_at = serializers.DateTimeField(read_only=True, allow_null=True)
    terminal = serializers.SerializerMethodField()
    # ADR-0101 verdicts from the carry-over (#5401); ``blocked`` rows stayed behind.
    carry_over_warnings = CarryOverWarningSerializer(many=True, read_only=True)

    @extend_schema_field(serializers.BooleanField())
    def get_terminal(self, obj: Any) -> bool:
        """Whether this request will never be attempted again.

        COMPLETED is terminal by success. FAILED is terminal only once the retry
        clock is null — either the failure is unfixable (sprint cancelled or not
        closable) or the attempt budget is spent.
        """
        from trueppm_api.apps.projects.models import SprintCloseRequestStatus

        if obj.status == SprintCloseRequestStatus.COMPLETED:
            return True
        return bool(obj.status == SprintCloseRequestStatus.FAILED and obj.next_attempt_at is None)

    @extend_schema_field(serializers.CharField())
    def get_error_message(self, obj: Any) -> str:
        """The stored failure text for a human Admin; a fixed summary otherwise.

        Fails closed: a missing request in context, an unresolvable role, or an
        agent credential yields the summary rather than the raw string.
        """
        from trueppm_api.apps.access.models import Role
        from trueppm_api.apps.access.permissions import _membership_role
        from trueppm_api.apps.projects.models import SprintCloseRequestStatus, is_agent_token

        if not obj.error_message:
            return ""

        request = self.context.get("request")
        # An agent credential never receives the raw text, whatever its owner's
        # role. The gate above exists because a database or broker failure puts
        # internal hostnames, container IPs, DB usernames, and SQL fragments in
        # this string; an ``mcp:read`` token resolves to its owner, so gating on
        # role alone would hand exactly that to an Admin's agent — and from there
        # into an LLM context, possibly a hosted one. ``is_agent_token`` is the
        # single place that human-vs-agent distinction is made (#2877), so this
        # guard cannot drift from the other MCP controls. ``failure_reason`` above
        # is unconditional, so an agent still learns *why* — just not the internals.
        if request is not None and is_agent_token(getattr(request, "auth", None)):
            role = None
        else:
            role = _membership_role(request, obj.sprint.project_id) if request is not None else None
        if role is not None and role >= Role.ADMIN:
            return str(obj.error_message)

        # Deliberately does not vary with the exception: anything derived from it
        # is the leak this gate exists to stop.
        if obj.status == SprintCloseRequestStatus.FAILED and obj.next_attempt_at is None:
            return (
                "The close failed and will not be retried. The sprint is still open — "
                "ask a project admin for the details."
            )
        return "The close failed and will be retried automatically."


class SprintScopeChangeSerializer(serializers.Serializer[dict[str, Any]]):
    """Read-only response shape for an accept/reject scope-change action (ADR-0102 §5).

    Mirrors the row dict TaskSerializer.get_sprint_scope_changes emits so the
    frontend has one shape for both the drawer list and the action responses.
    """

    id = serializers.UUIDField(read_only=True)
    task = serializers.UUIDField(source="task_id", read_only=True)
    sprint = serializers.UUIDField(source="sprint_id", read_only=True)
    item_name = serializers.CharField(read_only=True)
    status = serializers.ChoiceField(choices=ScopeChangeStatus.choices, read_only=True)
    goal_impact = serializers.BooleanField(read_only=True)
    added_at = serializers.DateTimeField(read_only=True)
    # ADR-1485 D1: ``slip`` rows carry the proposed dates and the batch they share.
    kind = serializers.ChoiceField(choices=ScopeChangeKind.choices, read_only=True)
    proposed_start = serializers.DateField(read_only=True, allow_null=True)
    proposed_finish = serializers.DateField(read_only=True, allow_null=True)
    batch_id = serializers.UUIDField(read_only=True, allow_null=True)
    reason = serializers.CharField(read_only=True)
    decision_reason = serializers.CharField(read_only=True)
    decided_via = serializers.ChoiceField(
        choices=ScopeDecisionAuthority.choices,
        read_only=True,
        allow_null=True,
        help_text=(
            "The capacity the decider acted in, stored when they decided: `team` (Scrum "
            "Master or Product Owner) or `admin_override` (Admin or Owner holding neither). "
            "Null means not known: undecided, closed by the system, decided before this "
            "was recorded, or rejected at sprint close by a person who could no longer "
            "decide scope when the close ran. Never read null as either kind."
        ),
    )


class SprintScopeChangeSingleActionResultSerializer(SprintScopeChangeSerializer):
    """Response shape for the single-item accept/reject scope-change actions (#3685).

    The row fields of ``SprintScopeChangeSerializer`` plus the sprint's
    ``pending_count``, matching what ``SprintScopeChangeViewSet._act`` actually
    returns — distinct from ``SprintScopeChangeBulkResultSerializer``, which wraps
    a *list* of rows under ``accepted``/``rejected`` for the sprint-scoped bulk
    actions.
    """

    pending_count = serializers.IntegerField(read_only=True)


class ScopeChangeDecisionSerializer(serializers.Serializer[dict[str, Any]]):
    """Optional body for the single-row accept/reject actions (ADR-1485 D1, D10).

    ``reason`` is the decider's reason, stored on the row as ``decision_reason``
    and returned to the requester on a rejected commitment slip.
    """

    reason = serializers.CharField(required=False, allow_blank=True, max_length=500, default="")


class ScopeChangeBulkSerializer(serializers.Serializer[dict[str, Any]]):
    """Validate the body for the bulk accept/reject endpoints (ADR-0102 §5).

    ``ids`` is the list of SprintScopeChange UUIDs to act on; omit or pass an
    empty list to act on *all* PENDING scope changes in the sprint.
    """

    ids = serializers.ListField(
        child=serializers.UUIDField(), required=False, default=list, allow_empty=True
    )
    # ADR-1485 D1: act on one commitment-slip batch (every slip one request made).
    batch_id = serializers.UUIDField(required=False, allow_null=True, default=None)
    reason = serializers.CharField(required=False, allow_blank=True, max_length=500, default="")


class ScopeChangeBulkFailureSerializer(serializers.Serializer[dict[str, Any]]):
    """One row a bulk scope-change decision could not apply; it stays PENDING."""

    id = serializers.UUIDField(read_only=True)
    detail = serializers.CharField(read_only=True)


class SprintScopeChangeBulkResultSerializer(serializers.Serializer[dict[str, Any]]):
    """``{"<accepted|rejected>": [...], "pending_count": N}`` for the bulk scope-change
    actions (ADR-0102 §5, #3652).

    ``POST .../scope-changes/accept`` only ever populates ``accepted``; ``POST
    .../scope-changes/reject`` only ever populates ``rejected`` — each field is
    ``required=False`` because the other is never present on that action's
    response, and both actions share one schema component rather than each
    declaring a near-duplicate.
    """

    accepted = SprintScopeChangeSerializer(many=True, read_only=True, required=False)
    rejected = SprintScopeChangeSerializer(many=True, read_only=True, required=False)
    # ADR-1485 D1: slips closed without applying (REJECTED, dates kept): refused as
    # stale, or superseded by another row for the same task accepted in this call.
    stale = SprintScopeChangeSerializer(many=True, read_only=True, required=False)
    # Rows whose decision raised (e.g. an accepted slip's replay failed validation);
    # they were left PENDING.
    failed = ScopeChangeBulkFailureSerializer(many=True, read_only=True, required=False)
    pending_count = serializers.IntegerField(read_only=True)


class ProjectVelocitySprintEntrySerializer(serializers.Serializer[dict[str, Any]]):
    """One sprint row in :func:`services.velocity_summary_unfiltered` (#984, #3679)."""

    id = serializers.CharField(read_only=True)
    name = serializers.CharField(read_only=True)
    qualified_id = serializers.CharField(
        required=False, help_text="Project-qualified sprint reference, such as PLAT-SP-3."
    )
    start_date = serializers.DateField(read_only=True)
    finish_date = serializers.DateField(read_only=True)
    committed_points = serializers.IntegerField(read_only=True, allow_null=True)
    completed_points = serializers.IntegerField(read_only=True, allow_null=True)
    committed_task_count = serializers.IntegerField(read_only=True, allow_null=True)
    completed_task_count = serializers.IntegerField(read_only=True, allow_null=True)
    delta_vs_prior_points = serializers.IntegerField(read_only=True, allow_null=True)
    delta_vs_prior_tasks = serializers.IntegerField(read_only=True, allow_null=True)
    exclude_from_velocity = serializers.BooleanField(read_only=True)


class ProjectVelocitySerializer(serializers.Serializer[dict[str, Any]]):
    """Response shape for ``GET /api/v1/projects/{id}/velocity/``.

    See :func:`services.velocity_summary_unfiltered`, gated by
    :func:`signal_privacy_services.velocity_summary_for`.

    ``velocity_suppressed`` is present only when
    :func:`signal_privacy_services.suppress_velocity_summary` redacted the
    team-private detail for a reader outside the velocity audience (ADR-0104
    §2.1) — ``sprints`` is emptied and the point-based fields are nulled in that
    case, so it is the discriminator a client checks rather than re-deriving
    suppression from an empty list (#3679).
    """

    sprints = ProjectVelocitySprintEntrySerializer(many=True, read_only=True)
    rolling_avg_points = serializers.FloatField(allow_null=True)
    rolling_stdev_points = serializers.FloatField(allow_null=True)
    forecast_range_low = serializers.IntegerField(allow_null=True)
    forecast_range_high = serializers.IntegerField(allow_null=True)
    rolling_avg_tasks = serializers.FloatField(allow_null=True)
    rolling_stdev_tasks = serializers.FloatField(allow_null=True)
    # ADR-0065: rolling team_velocity_per_day used by CPM velocity feedback.
    # Null until enough closed sprints exist (see MIN_CLOSED_SPRINTS_FOR_SUGGESTION).
    team_velocity_per_day = serializers.FloatField(allow_null=True)
    # ADR-0113: how many of the displayed sprints are flagged exclude_from_velocity,
    # so the UI can render "N excluded from this forecast". Each entry in `sprints`
    # also carries its own `exclude_from_velocity` flag for per-bar marking.
    excluded_count = serializers.IntegerField()
    velocity_suppressed = serializers.BooleanField(read_only=True, required=False)


# The answer stamp (ADR-0112 §2.1) is assigned after the class body because a leading
# underscore is not a valid declarative field name; same pattern as
# ScheduleDrivingChainSerializer.
ProjectVelocitySerializer._declared_fields["_provenance"] = AnswerProvenanceSerializer()


@extend_schema_serializer(component_name="PromoteToMilestone")
class PromoteToMilestoneRequestSerializer(serializers.Serializer[dict[str, Any]]):
    """Validate the body for ``POST /api/sprints/{id}/promote-to-milestone/``.

    All fields optional. ``milestone_id`` set → bind an existing milestone
    (``name``/``target_date`` are ignored). Omitted → create+bind a new milestone,
    honoring the optional create overrides (ADR-0106 §E1.2, #928): a blank/absent
    ``name`` falls back to the sprint-goal-derived default; an absent
    ``target_date`` falls back to the sprint ``finish_date``.
    """

    milestone_id = serializers.UUIDField(required=False, allow_null=True)
    name = serializers.CharField(
        required=False, allow_blank=True, max_length=255, trim_whitespace=True
    )
    target_date = serializers.DateField(required=False, allow_null=True)


class PullActionItemToSprintBodySerializer(serializers.Serializer[dict[str, Any]]):
    """Body of ``POST /sprints/{id}/retrospective/action-items/{item_pk}/pull-to-sprint/``.

    Documents what the handler reads; the handler still does its own lookup so the
    404 (unknown target sprint) stays distinct from the 400 (field absent).
    """

    target_sprint_id = serializers.UUIDField()


class RetroBoardItemCreateBodySerializer(serializers.Serializer[dict[str, Any]]):
    """Body of ``POST /sprints/{id}/retro-board/`` (create a sticky).

    ``column`` is a plain string rather than a choice field so the component does not
    mint a second enum that collides with the model's ``RetroColumn`` name.
    """

    column = serializers.CharField(
        required=False, help_text="A RetroColumn key; default went_well."
    )
    text = serializers.CharField(max_length=2000)
    color = serializers.CharField(required=False, allow_blank=True)


class PulseBodySerializer(serializers.Serializer[dict[str, Any]]):
    """Body of ``PUT /sprints/{id}/pulse/`` — one-tap team-health response (1-5 each)."""

    mood = serializers.IntegerField(min_value=1, max_value=5)
    energy = serializers.IntegerField(min_value=1, max_value=5)
    confidence = serializers.IntegerField(min_value=1, max_value=5, required=False, allow_null=True)


class ReorderEntrySerializer(serializers.Serializer[dict[str, Any]]):
    """One ``{id, server_version}`` row of a reorder body (optimistic lock per row)."""

    id = serializers.UUIDField()
    server_version = serializers.IntegerField()


class ProductBacklogReorderBodySerializer(serializers.Serializer[dict[str, Any]]):
    """Body of ``POST /projects/{id}/product-backlog/reorder/`` (complete backlog, 1-2000)."""

    stories = ReorderEntrySerializer(many=True)


class QueueReorderBodySerializer(serializers.Serializer[dict[str, Any]]):
    """Body of ``POST /projects/{id}/queue/reorder/`` (one queue group, 1-2000)."""

    tasks = ReorderEntrySerializer(many=True)


class SprintReorderBodySerializer(serializers.Serializer[dict[str, Any]]):
    """Body of ``POST /sprints/{id}/reorder/`` (complete sprint set, 1-2000)."""

    tasks = ReorderEntrySerializer(many=True)


class SprintDemoListReorderBodySerializer(serializers.Serializer[dict[str, Any]]):
    """Body of ``POST /sprints/{id}/demo-list/reorder/`` (complete demo set, 1-500).

    Demo outcomes are ordered by id alone — unlike the task reorders there is no
    per-row ``server_version`` lock; the handler detects a changed set instead.
    """

    outcome_ids = serializers.ListField(child=serializers.UUIDField())


class TaskAnchorReorderBodySerializer(serializers.Serializer[dict[str, Any]]):
    """Body of ``POST /tasks/{id}/reorder/`` — exactly one anchor.

    All three fields are optional in the schema; the handler requires exactly one
    of ``before_id``, ``after_id`` or ``to_end: true`` and answers 400 otherwise.
    """

    before_id = serializers.UUIDField(required=False)
    after_id = serializers.UUIDField(required=False)
    to_end = serializers.BooleanField(required=False)


class OwnershipTransferBodySerializer(serializers.Serializer[dict[str, Any]]):
    """Body of ``POST /projects/{id}/transfer/``.

    The ids are the stock ``auth.User`` integer PK, so they are declared integer.
    The handlers read ``request.data`` directly and ``User.objects.get(pk=...)``
    also accepts a numeric string, which the web client still sends; this
    serializer only feeds the schema.
    """

    new_owner_user_id = serializers.IntegerField()


class SponsorshipTransferBodySerializer(OwnershipTransferBodySerializer):
    """Body of ``POST /programs/{id}/transfer-sponsorship/``."""

    new_lead_user_id = serializers.IntegerField(required=False)


class ProgramSplitEntrySerializer(serializers.Serializer[dict[str, Any]]):
    """One sub-program of a split: its name and the projects moved under it."""

    name = serializers.CharField()
    project_ids = serializers.ListField(child=serializers.UUIDField())


class ProgramSplitBodySerializer(serializers.Serializer[dict[str, Any]]):
    """Body of ``POST /programs/{id}/split/`` (1-50 sub-programs)."""

    splits = ProgramSplitEntrySerializer(many=True)


class LoadSampleBodySerializer(serializers.Serializer[dict[str, Any]]):
    """Body of ``POST /programs/load-sample/``; ``sample`` defaults to the launch demo."""

    sample = serializers.CharField(required=False)


class ReforecastPreviewSerializer(serializers.Serializer[dict[str, Any]]):
    """Response shape for ``GET /api/sprints/{id}/reforecast-preview/`` (§E1.1, #928).

    Computed-not-stored dry run. ``basis`` is a plain ``CharField`` (not a
    ``ChoiceField``) on purpose — a ``TextChoices``-backed enum here would collide
    with the ``ForecastBasis`` name drf-spectacular will mint when §5's
    ``ForecastSnapshot`` lands (project memory: drf_enum_name_collision). Carries
    only the team-pace **band** + dates, never the per-sprint velocity series.
    """

    basis = serializers.CharField()
    cpm_finish = serializers.DateField(allow_null=True)
    p50 = serializers.DateField(allow_null=True)
    p80 = serializers.DateField(allow_null=True)
    p95 = serializers.DateField(allow_null=True)
    velocity_low = serializers.IntegerField(allow_null=True)
    velocity_high = serializers.IntegerField(allow_null=True)
    unmodeled_dependency = serializers.BooleanField()
    unmodeled_predecessor_ids = serializers.ListField(
        child=serializers.UUIDField(),
        help_text=(
            "Predecessors of the milestone that the forecast does not model, limited to "
            "those in projects the caller can read. It can be empty while "
            "unmodeled_dependency is true."
        ),
    )


class MilestoneListItemSerializer(serializers.Serializer[Any]):
    """Slim milestone row for the bind-existing picker (§E1.3, #928).

    ``is_bound`` is annotated on the queryset (an ``Exists`` over targeting
    sprints) — read off the model instance, not the DB column.
    """

    id = serializers.UUIDField(read_only=True)
    name = serializers.CharField(read_only=True)
    wbs_path = serializers.CharField(read_only=True)
    # Plain Serializer, so Task's field-level help_text is not inherited — spelled out
    # so the picker's schema states the ADR-1152 null contract like every other surface.
    early_finish = serializers.DateField(
        read_only=True, allow_null=True, help_text=CPM_OUTPUT_HELP.format(what="CPM early finish")
    )
    is_bound = serializers.BooleanField(read_only=True)


class PreviousForecastSnapshotSerializer(serializers.Serializer[Any]):
    """The immediately-prior milestone snapshot, for the delta-since-last-close read (#730).

    A slim projection of ``ForecastSnapshot`` — the card diffs this against the
    latest snapshot to show "milestone finish moved {prev} → {current}". Only the
    deterministic ``cpm_finish`` drives the visible delta (web-rule 166: the
    velocity band is never rendered as an exact date); ``velocity_low/high`` are
    carried so the below-audience velocity gate can null them (mirrors the latest
    row, #981), and ``basis`` lets the client keep percentile vocabulary honest.
    """

    cpm_finish = serializers.DateField(allow_null=True)
    cpm_finish_at_day_start = serializers.BooleanField(
        allow_null=True,
        help_text=(
            "True when cpm_finish is the START of that day (a milestone shown at the "
            "start of its day), false for its end, null when unknown (a snapshot "
            "written before this field existed). The start of a Monday is the same "
            "point in working time as the end of the Friday before it."
        ),
    )
    p50 = serializers.DateField(allow_null=True)
    p80 = serializers.DateField(allow_null=True)
    velocity_low = serializers.IntegerField(allow_null=True)
    velocity_high = serializers.IntegerField(allow_null=True)
    basis = serializers.CharField()
    confidence = serializers.CharField(allow_null=True)
    taken_at = serializers.DateTimeField()


class ForecastSnapshotSerializer(serializers.ModelSerializer[ForecastSnapshot]):
    """A persisted milestone reforecast row (ADR-0106 §5, #860).

    Carries the band + dates only — never the per-sprint velocity series (the
    at-rest half of the velocity-privacy guarantee, §3). ``milestone_name`` is
    surfaced for the forecast list; the FK is SET_NULL so it may be absent for a
    deleted milestone's lingering history.

    ``previous`` / ``previous_sprint_name`` (#730) carry the immediately-prior
    snapshot and the name of the closed sprint whose reforecast produced *this*
    row (when it can be attributed to exactly one), so the bridge proof card can
    render the "finish moved X → Y since {sprint}" delta without a second read.
    Both are populated by ``project_forecast`` as plain attributes on the instance;
    absent (``None``) when there is no prior snapshot or no unambiguous close.
    """

    milestone_id = serializers.UUIDField(read_only=True, allow_null=True)
    milestone_name = serializers.SerializerMethodField()
    previous = serializers.SerializerMethodField()
    previous_sprint_name = serializers.SerializerMethodField()
    cpm_finish_at_day_start = serializers.BooleanField(
        read_only=True,
        allow_null=True,
        help_text=(
            "True when cpm_finish is the START of that day (a milestone shown at the "
            "start of its day), false for its end, null when unknown (a snapshot "
            "written before this field existed). The start of a Monday is the same "
            "point in working time as the end of the Friday before it."
        ),
    )
    cpm_finish_shift_days = serializers.SerializerMethodField(
        help_text=(
            "Signed calendar-day move of cpm_finish since `previous` (positive = "
            "later), measured in working time: a finish whose shown date only hops "
            "a weekend or holiday (end of Friday to start of Monday) is 0. Null when "
            "there is no previous snapshot or either side has no finish (#4178)."
        )
    )

    milestone_qualified_id = serializers.SerializerMethodField(
        help_text="The milestone's citable reference (``PLAT-T-10``)."
    )

    def get_milestone_qualified_id(self, obj: ForecastSnapshot) -> str:
        return format_qualified_task_ref(obj.milestone) if obj.milestone else ""

    @extend_schema_field(serializers.IntegerField(allow_null=True))
    def get_cpm_finish_shift_days(self, obj: ForecastSnapshot) -> int | None:
        return cast("int | None", getattr(obj, "cpm_finish_shift_days", None))

    def get_milestone_name(self, obj: ForecastSnapshot) -> str | None:
        return obj.milestone.name if obj.milestone else None

    @extend_schema_field(PreviousForecastSnapshotSerializer(allow_null=True))
    def get_previous(self, obj: ForecastSnapshot) -> dict[str, Any] | None:
        prev = getattr(obj, "previous", None)
        if prev is None:
            return None
        return cast(dict[str, Any], PreviousForecastSnapshotSerializer(prev).data)

    @extend_schema_field(serializers.CharField(allow_null=True))
    def get_previous_sprint_name(self, obj: ForecastSnapshot) -> str | None:
        return cast("str | None", getattr(obj, "previous_sprint_name", None))

    class Meta:
        model = ForecastSnapshot
        fields = [
            "id",
            "milestone_id",
            "milestone_qualified_id",
            "milestone_name",
            "basis",
            "cpm_finish",
            "cpm_finish_at_day_start",
            "cpm_finish_shift_days",
            "p50",
            "p80",
            "velocity_low",
            "velocity_high",
            "confidence",
            "unmodeled_dependency",
            "taken_at",
            "previous",
            "previous_sprint_name",
        ]
        read_only_fields = fields


class VelocitySprintEntrySerializer(serializers.Serializer[dict[str, Any]]):
    """One closed sprint of the velocity series (``_velocity_sprint_entries``)."""

    id = serializers.UUIDField()
    name = serializers.CharField()
    qualified_id = serializers.CharField(
        required=False, help_text="Project-qualified sprint reference, such as PLAT-SP-3."
    )
    start_date = serializers.CharField()
    finish_date = serializers.CharField()
    committed_points = serializers.IntegerField(allow_null=True)
    completed_points = serializers.IntegerField(allow_null=True)
    committed_task_count = serializers.IntegerField(allow_null=True)
    completed_task_count = serializers.IntegerField(allow_null=True)
    delta_vs_prior_points = serializers.IntegerField(allow_null=True)
    delta_vs_prior_tasks = serializers.IntegerField(allow_null=True)
    exclude_from_velocity = serializers.BooleanField()


class VelocitySummarySerializer(serializers.Serializer[dict[str, Any]]):
    """Rolling velocity stats + the series (``velocity_summary_unfiltered``)."""

    sprints = VelocitySprintEntrySerializer(many=True)
    rolling_avg_points = serializers.FloatField(allow_null=True)
    rolling_stdev_points = serializers.FloatField(allow_null=True)
    forecast_range_low = serializers.IntegerField(allow_null=True)
    forecast_range_high = serializers.IntegerField(allow_null=True)
    rolling_avg_tasks = serializers.FloatField(allow_null=True)
    rolling_stdev_tasks = serializers.FloatField(allow_null=True)
    team_velocity_per_day = serializers.FloatField(allow_null=True)
    excluded_count = serializers.IntegerField()


class ProjectMilestoneConfidenceSerializer(serializers.Serializer[dict[str, Any]]):
    """One row of ``milestone_confidence`` on ``GET /projects/{id}/forecast/`` (#1103)."""

    milestone_id = serializers.UUIDField()
    milestone_qualified_id = serializers.CharField(
        help_text="The milestone's citable reference (``PLAT-T-10``)."
    )
    milestone_name = serializers.CharField()
    forecast = MilestoneForecastSerializer()


class ProjectForecastSerializer(serializers.Serializer[dict[str, Any]]):
    """Project forecast read response (ADR-0106 §5, #487/#860).

    ``velocity`` is the full ``velocity_summary_unfiltered`` payload (avg ± 1σ + the
    per-sprint series). The ADR-0104 velocity privacy gate (#553/#981) suppresses
    the series — and nulls ``remaining_committed_points`` + ``sprints_to_complete_*``
    and the milestone velocity band — for readers below the velocity audience, so
    those fields are nullable. ``sprints_to_complete_*`` is the remaining committed
    backlog re-paced by the velocity band into a sprint count range; ``milestones``
    is the latest snapshot per bound milestone.
    """

    velocity = VelocitySummarySerializer()
    # Nulled (with sprints_to_complete_*) for below-velocity-audience readers by
    # the ADR-0104 gate (#981) — declared nullable so schema-driven clients (the
    # MCP/SDK contract class of #997) see the suppressed shape.
    remaining_committed_points = serializers.IntegerField(allow_null=True)
    sprints_to_complete_low = serializers.IntegerField(allow_null=True)
    sprints_to_complete_high = serializers.IntegerField(allow_null=True)
    milestones = ForecastSnapshotSerializer(many=True, read_only=True)
    milestone_confidence = ProjectMilestoneConfidenceSerializer(
        many=True,
        help_text=(
            "Every milestone a sprint is bound to, with its forecast in the shape the "
            "overview and the sprint reads use. A milestone without a band is listed "
            "with the reason."
        ),
    )
    # ADR-1485 D4 (#5130): which forecast every client headlines, per caller.
    headline_forecast_kind = serializers.ChoiceField(choices=HeadlineForecastKind.choices)
    headline_forecast_reason = serializers.ChoiceField(
        choices=HeadlineForecastReason.choices,
        help_text=(
            "Why this kind. `velocity_withheld` means the caller is below the velocity "
            "audience, and says nothing about whether a velocity forecast exists."
        ),
    )


class SprintForecastSerializer(serializers.Serializer[dict[str, Any]]):
    """Unified backlog delivery forecast response (#487, ADR-0130 D3 #1161).

    P50/P80/P95 calendar dates for clearing the remaining backlog at the team's
    historical pace, from one of two bases:

    - **velocity** (closed-sprint story points): ``forecast_basis="velocity"``,
      ``remaining_points`` + ``p50/p80_sprints`` populated, ``status`` ``"ready"``
      once there are ≥2 closed sprints and a backlog, else ``"warming_up"``.
    - **throughput** (weekly item completions — a continuous-flow / kanban team):
      ``forecast_basis="throughput"``, ``remaining_count`` populated, ``status``
      ``"ready"`` once there are ≥4 non-zero throughput weeks and a backlog, else
      the honest ``"insufficient_flow_history"`` (no false precision).

    ``forecast_basis`` is the ADR-0130 D3 input discriminator so a consumer never
    compares a throughput forecast to a velocity one unknowingly. ``basis`` is kept
    as the legacy ``"monte_carlo"`` constant for existing clients; both bases are
    real Monte Carlo simulations, so percentile vocabulary is honest (web-rule 166).

    The forecast *dates* follow the velocity precedent under ADR-0104/0130 D4 —
    schedule confidence remains visible — but every velocity/throughput-derived
    field is nulled for readers below the relevant signal audience, in which case
    ``velocity_suppressed`` is true.
    """

    status = serializers.ChoiceField(choices=["ready", "warming_up", "insufficient_flow_history"])
    remaining_points = serializers.IntegerField(allow_null=True)
    # Throughput-path remaining backlog *item count* (null on the velocity path,
    # which forecasts in points). ADR-0130 D3.
    remaining_count = serializers.IntegerField(allow_null=True)
    # Nulled for below-velocity-audience readers (ADR-0104): the closed-sprint /
    # throughput-week count is a team-private organisational fact, like excluded_count.
    sample_count = serializers.IntegerField(allow_null=True)
    p50_sprints = serializers.IntegerField(allow_null=True)
    p80_sprints = serializers.IntegerField(allow_null=True)
    p50_date = serializers.DateField(allow_null=True)
    p80_date = serializers.DateField(allow_null=True)
    p95_date = serializers.DateField(allow_null=True)
    basis = serializers.CharField()
    # New ADR-0130 D3 discriminator: "velocity" | "throughput".
    forecast_basis = serializers.CharField()
    velocity_suppressed = serializers.BooleanField()
    # #2469: true when at least one simulated run hit the bootstrap horizon
    # (min(ceil(remaining / mean pace) * 4 + 10, MAX_VELOCITY_SPRINTS) periods) and
    # was clamped there, so P80/P95 are lower bounds rather than estimates. Null
    # until a forecast exists, and for a reader below the velocity audience.
    horizon_saturated = serializers.BooleanField(allow_null=True)


@extend_schema_serializer(component_name="FlowPercentiles")
class _FlowPercentilesSerializer(serializers.Serializer[dict[str, Any]]):
    """P50/P80/P95 day-count distribution for cycle or lead time (ADR-0130 D1).

    All three are null when no task completed in the window, or when the historical
    distributions are suppressed for a below-audience reader (ADR-0130 D4).
    """

    p50 = serializers.IntegerField(allow_null=True)
    p80 = serializers.IntegerField(allow_null=True)
    p95 = serializers.IntegerField(allow_null=True)


@extend_schema_serializer(component_name="FlowDataIntegrity")
class _FlowDataIntegritySerializer(serializers.Serializer[dict[str, Any]]):
    """Aggregate-only advisory counts so a consumer can caveat the metrics (D1).

    Never per-person (Priya): only project-wide totals of cards whose history makes
    the cycle/lead/CFD numbers less trustworthy (bulk moves, backdated edits, missing
    transitions). Always present, even under suppression.
    """

    bulk_moved_count = serializers.IntegerField()
    backdated_count = serializers.IntegerField()
    missing_transition_count = serializers.IntegerField()


class FlowMetricsSerializer(serializers.Serializer[dict[str, Any]]):
    """Methodology-neutral flow analytics response (ADR-0130 D1, #1072).

    Cycle/lead-time distributions, a cumulative flow diagram (CFD), and a weekly
    throughput series — all computed-on-read from ``Task`` history, no new model.

    ``cfd`` entries and the per-day ``counts`` are keyed by **raw status strings**
    (``BACKLOG``/``NOT_STARTED``/``IN_PROGRESS``/``REVIEW``/``COMPLETE``) via plain
    ``DictField``s rather than a ``TaskStatus``-typed ChoiceField, so drf-spectacular
    emits no new status-enum component (avoiding the known enum-name-collision
    regression class; project_drf_enum_name_collision).

    The historical distributions (``cycle_time``/``lead_time``/``cfd``/``throughput``)
    are team-private (ADR-0130 D4): for a reader below the ``flow_metrics`` audience the
    view empties them and sets ``flow_metrics_suppressed=true``. The ``data_integrity``
    advisory block and the window metadata survive suppression.
    """

    window_days = serializers.IntegerField()
    since = serializers.DateField()
    until = serializers.DateField()
    cycle_time = _FlowPercentilesSerializer()
    lead_time = _FlowPercentilesSerializer()
    cfd = serializers.ListField(child=serializers.DictField())
    throughput = serializers.ListField(child=serializers.DictField())
    data_integrity = _FlowDataIntegritySerializer()
    flow_metrics_suppressed = serializers.BooleanField()


# ---------------------------------------------------------------------------
# Sprint retrospective (issue #231)
# ---------------------------------------------------------------------------


class RetroActionItemSerializer(serializers.ModelSerializer[RetroActionItem]):
    """Retro action item, including the task it was promoted to.

    ``promoted_task_id`` links back to the task created by promotion, and the assignee
    is shown by username (``assignee_username``). ``assignee`` itself is read-only.
    """

    # ``assignee`` is read-only (#5165): every write goes through the retro PUT, which
    # validates membership in ``_validate_retro_assignees`` (#1725), so a writable
    # default-queryset FK here would only be a second, unchecked door onto any account.
    # A departed assignee still renders by username: the row is a historical record of
    # who the item was assigned to, and the write path already refuses a non-member, so
    # a stored non-member can only be someone who left after being assigned.
    assignee_username = serializers.SerializerMethodField()

    def get_assignee_username(self, obj: RetroActionItem) -> str | None:
        return getattr(obj.assignee, "username", None) if obj.assignee else None

    class Meta:
        model = RetroActionItem
        fields = [
            "id",
            "text",
            "assignee",
            "assignee_username",
            "story_points",
            "promoted_task_id",
            "created_at",
        ]
        read_only_fields = [
            "id",
            "assignee",
            "promoted_task_id",
            "created_at",
            "assignee_username",
        ]


class RetroBoardItemSerializer(serializers.ModelSerializer[RetroBoardItem]):
    """A live retro-board sticky (ADR-0117 §1).

    ``author`` is surfaced as ``author_username`` for the attribution chip; the
    column/position/color round-trip the board layout. ``converted_action_item_id``
    lets the UI render a "→ action" affordance once a sticky has been distilled.
    Writes accept ``column``, ``text``, ``color``, ``position``; ``author`` is set
    server-side from the request user, never trusted from the body.
    """

    author_username = serializers.SerializerMethodField()

    def get_author_username(self, obj: RetroBoardItem) -> str | None:
        return getattr(obj.author, "username", None) if obj.author else None

    class Meta:
        model = RetroBoardItem
        fields = [
            "id",
            "retro",
            "column",
            "text",
            "author",
            "author_username",
            "position",
            "color",
            "converted_action_item_id",
            "created_at",
            "updated_at",
        ]
        read_only_fields = [
            "id",
            "retro",
            "author",
            "author_username",
            "converted_action_item_id",
            "created_at",
            "updated_at",
        ]


class RetroBoardStateSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/sprints/{id}/retro-board/`` (ADR-0117 §1, #3652).

    ``POST`` on the same path creates one sticky and returns a bare
    ``RetroBoardItemSerializer`` instead of this envelope — declared separately
    on the view since the two methods return different shapes.
    """

    columns = RetroBoardColumnSerializer(many=True, read_only=True)
    items = RetroBoardItemSerializer(many=True, read_only=True)


class PulseResponseSerializer(serializers.ModelSerializer[PulseResponse]):
    """A single team member's pulse answer — only ever the requester's own (#923).

    Raw responses are never serialized for anyone but their own author: the team
    sees the *aggregate* trend, never an individual's mood/energy (ADR-0117 §5).
    This serializer backs the one-tap upsert and the requester's own echo only.
    """

    class Meta:
        model = PulseResponse
        fields = ["id", "retro", "mood", "energy", "confidence", "updated_at"]
        read_only_fields = ["id", "retro", "updated_at"]


class SprintRetroSerializer(serializers.ModelSerializer[SprintRetro]):
    """Sprint retrospective + nested action items — full content (ADR-0071).

    Returned to MEMBER+ on the project's team when team_visibility=TEAM_ONLY,
    or to VIEWER+ when team_visibility=PROJECT. Below the visibility
    threshold, use ``SprintRetroSummarySerializer`` instead.
    """

    action_items = RetroActionItemSerializer(many=True, read_only=True)
    kind = serializers.SerializerMethodField()

    def get_kind(self, obj: SprintRetro) -> str:
        return "full"

    class Meta:
        model = SprintRetro
        fields = [
            "id",
            "sprint",
            "notes",
            "team_visibility",
            "created_by",
            "created_at",
            "updated_at",
            "action_items",
            "kind",
        ]
        read_only_fields = [
            "id",
            "sprint",
            "created_by",
            "created_at",
            "updated_at",
            "action_items",
            "kind",
        ]


class SprintRetroSummarySerializer(serializers.ModelSerializer[SprintRetro]):
    """Counts-only retro view for callers below the visibility threshold.

    Surfaces ``action_items_count`` and ``promoted_count`` so the UI can
    render a "team only" summary card with shape but never the raw text.
    Enterprise rollups read this serializer (ADR-0071 §6).
    """

    action_items_count = serializers.SerializerMethodField()
    promoted_count = serializers.SerializerMethodField()
    kind = serializers.SerializerMethodField()

    def get_kind(self, obj: SprintRetro) -> str:
        return "summary"

    def get_action_items_count(self, obj: SprintRetro) -> int:
        # Read the prefetch cache populated by the retro action's .prefetch_related(
        # "action_items") so this does not issue a per-retro COUNT query.
        return sum(1 for item in obj.action_items.all() if not item.is_deleted)

    def get_promoted_count(self, obj: SprintRetro) -> int:
        # Same: iterate the prefetch cache rather than issuing a filtered COUNT.
        return sum(
            1
            for item in obj.action_items.all()
            if not item.is_deleted and item.promoted_task_id is not None
        )

    class Meta:
        model = SprintRetro
        fields = [
            "id",
            "sprint",
            "team_visibility",
            "created_at",
            "updated_at",
            "action_items_count",
            "promoted_count",
            "kind",
        ]
        read_only_fields = fields


class SprintRetroActionItemWriteSerializer(serializers.Serializer[Any]):
    """One entry of a retro POST's ``action_items`` list — schema only (#4591).

    The view applies the list as a diff against the retro's live items: an entry
    with ``id`` edits that item in place (keeping its id and ``promoted_task_id``),
    one without ``id`` creates an item, and a live item the list no longer names
    is soft-deleted. Validation lives in the view, which must check ``id`` against
    the retro's own items; this serializer only documents the request shape.
    """

    id = serializers.UUIDField(
        required=False,
        help_text=(
            "Id of an action item on this retro to edit in place. Omit to create a "
            "new item. An id this retro has since deleted creates a new item; any "
            "other id returns 400."
        ),
    )
    text = serializers.CharField(
        allow_blank=True,
        help_text="Item text. Blank drops the entry (and deletes the item when id is set).",
    )
    assignee = serializers.IntegerField(
        required=False,
        allow_null=True,
        help_text="Project member user id. Omitted on an edit keeps the stored value.",
    )
    story_points = serializers.IntegerField(
        required=False,
        allow_null=True,
        min_value=0,
        max_value=32767,
        help_text="Whole number 0-32767. Omitted on an edit keeps the stored value.",
    )


class SprintRetroWriteSerializer(serializers.Serializer[Any]):
    """Request body for ``POST``/``PATCH /sprints/{id}/retro/`` — schema only.

    ``POST`` upserts ``notes`` and applies ``action_items`` as a diff; ``PATCH``
    reads ``team_visibility`` only.
    """

    notes = serializers.CharField(required=False, allow_blank=True)
    team_visibility = serializers.ChoiceField(choices=RetroVisibility.choices, required=False)
    action_items = SprintRetroActionItemWriteSerializer(many=True, required=False)


class RetroCarryoverItemSerializer(serializers.Serializer[Any]):
    """A single carryover row for the Sprint Planning "From last retro" lane.

    Built from a RetroActionItem + its source SprintRetro + Sprint short_id.
    Used by ``GET /projects/{pk}/retrospective/carryover/``.
    """

    action_item_id = serializers.UUIDField()
    text = serializers.CharField()
    from_retro_id = serializers.UUIDField()
    from_sprint_short_id = serializers.CharField(allow_null=True)
    from_sprint_qualified_id = serializers.CharField(allow_null=True)
    from_sprint_id = serializers.UUIDField()
    promoted_task_id = serializers.UUIDField(allow_null=True)
    promoted_task_status = serializers.CharField(allow_null=True)
    promoted_task_short_id = serializers.CharField(allow_null=True)
    promoted_task_qualified_id = serializers.CharField(allow_null=True)
    age_days = serializers.IntegerField()
    assignee_id = serializers.IntegerField(allow_null=True)
    assignee_username = serializers.CharField(allow_null=True)
    story_points = serializers.IntegerField(allow_null=True)


class TaskSuggestedAssigneeSerializer(serializers.Serializer[Any]):
    """Read serializer for TaskSuggestedAssignee (ADR-0071 §5).

    Exposed on the My Work surface and on the task detail. Mutations go
    through dedicated accept/decline/revoke endpoints, not this serializer.
    """

    id = serializers.UUIDField(read_only=True)
    task_id = serializers.UUIDField(read_only=True)
    suggested_user_id = serializers.IntegerField(read_only=True)
    suggested_user_username = serializers.SerializerMethodField()
    suggested_by_id = serializers.IntegerField(read_only=True, allow_null=True)
    suggested_by_username = serializers.SerializerMethodField()
    reason = serializers.CharField(read_only=True)
    # ``source`` shadows DRF Field.source at the class level — typed as a
    # CharField at runtime, suppressed for mypy strict.
    source: serializers.CharField = serializers.CharField(read_only=True)  # type: ignore[assignment]
    state = serializers.CharField(read_only=True)
    created_at = serializers.DateTimeField(read_only=True)
    accepted_at = serializers.DateTimeField(read_only=True, allow_null=True)
    declined_at = serializers.DateTimeField(read_only=True, allow_null=True)

    def get_suggested_user_username(self, obj: Any) -> str | None:
        return getattr(obj.suggested_user, "username", None) if obj.suggested_user_id else None

    def get_suggested_by_username(self, obj: Any) -> str | None:
        return getattr(obj.suggested_by, "username", None) if obj.suggested_by_id else None


# ---------------------------------------------------------------------------
# My Work contributor surface (ADR-0065 Gap 2, issue #499)
# ---------------------------------------------------------------------------


class MeWorkTaskSerializer(serializers.Serializer[Any]):
    """Flat, contributor-facing task row for ``GET /me/work/``.

    Deliberately omits every CPM field (``early_start``, ``late_finish``,
    ``total_float``, ``wbs_path``, ``phase_id``) so the response carries no
    project-management vocabulary into a contributor's surface. ``is_critical``
    is the one CPM-derived signal exposed — but as a single boolean the UI
    renders as an icon with a plain-English tooltip ("delays here delay the
    project end date"), not as the words "critical path".

    ``due`` follows the ADR-0065 cascade:
        actual_finish → planned_start → sprint.finish_date → early_finish.
    ``due_source`` labels which step of the cascade produced the date so the
    UI can render "Due May 30 (planned)" vs "Ends with Sprint 12" — pure dates
    without their provenance erode contributor trust within a sprint.

    ``scheduled_start`` / ``scheduled_finish`` are the task's SPAN (ADR-0752),
    exposed so a client can ask "is this task scheduled during week W?" — the
    timesheet's zero-row rule (#4783). ``due`` cannot answer that: it is one
    end-ish date. They are the span, not the CPM remaining-work window
    (``early_start``), so they carry no float/criticality vocabulary.
    """

    id = serializers.UUIDField(read_only=True)
    short_id = serializers.CharField(read_only=True)
    # Server-formatted display references (#2430, #2671) — see TaskSerializer's
    # fields of the same name. My Work is a cross-project list rendered in the
    # global "Log time" picker (the log time form, #2671), so the raw hex short_id
    # was leaking there both as a label AND as the search predicate (typing a
    # task number never matched, since the filter matched against the hex).
    short_id_display = serializers.SerializerMethodField()
    qualified_id = serializers.SerializerMethodField()
    name = serializers.CharField(read_only=True)
    project_id = serializers.UUIDField(read_only=True)
    project_name = serializers.SerializerMethodField()
    # Program identity (#964, follow-up to #963). My Work is the genuinely
    # cross-program list, so each row carries its program's identity square +
    # name for wayfinding. All three are null for an orphan project (no program),
    # which the UI renders as the neutral unset square with no name — consistent
    # with the rest of the #963 program-identity system. No new permission
    # surface: the queryset is already hard-scoped to the caller's assignments.
    program_id = serializers.SerializerMethodField()
    program_name = serializers.SerializerMethodField()
    program_color = serializers.SerializerMethodField()
    sprint_id = serializers.UUIDField(read_only=True, allow_null=True)
    sprint_name = serializers.SerializerMethodField()
    # ADR-0102 §6: a pending injection SHOWS in My Work (the contributor needs to
    # see what is heading their way) with a muted "Pending acceptance" chip. The
    # me tree carries the read-state only — never accept/reject controls.
    sprint_pending = serializers.BooleanField(read_only=True)
    status = serializers.CharField(read_only=True)
    story_points = serializers.IntegerField(read_only=True, allow_null=True)
    remaining_points = serializers.IntegerField(read_only=True, allow_null=True)
    due = serializers.SerializerMethodField()
    due_source = serializers.SerializerMethodField()
    # Task span (ADR-0752, #4783). ``scheduled_start`` falls back to ``early_start``
    # (see ``get_scheduled_start``); ``scheduled_finish`` has no column — it is
    # always ``early_finish`` — so it is read under the ADR-0752 name, as
    # TaskSerializer does. All three are plain columns on the row already
    # fetched: no extra query per row.
    scheduled_start = serializers.SerializerMethodField()
    scheduled_finish = serializers.DateField(source="early_finish", read_only=True, allow_null=True)
    # Phase rows are rollups of their children; the client hides them (#5162).
    # Annotated by MeWorkView.get_queryset; False for a caller that bypasses it.
    is_phase = serializers.BooleanField(read_only=True, default=False)
    is_critical = serializers.SerializerMethodField()
    # Explicit human blocker (#476/#855). On this contributor surface "blocked"
    # means the human flag (a teammate said this can't proceed) — the dependency-
    # readiness ``is_blocked`` that the board card carries is deliberately absent
    # here, so within My Work ``is_blocked`` is unambiguous.
    is_blocked = serializers.SerializerMethodField()
    # blocked_reason is the assignee's own reason here (My Work returns only the
    # caller's tasks), so it is safe to expose in full — the reason-privacy gate
    # (ADR-0124) protects the *non*-assignee surfaces, not this one.
    blocked_reason = serializers.CharField(read_only=True)
    # ADR-0124 (#1135) structured blocker — the type chip + age badge the My Work
    # blocked row renders. blocker_type is "" when only free text was recorded.
    blocker_type = serializers.CharField(read_only=True)
    blocked_age_seconds = serializers.SerializerMethodField()
    # Server-computed bucket (#484): "today" | "this_sprint" | "upcoming". The
    # grouping decision is a server fact (API-first) so every client — web, mobile,
    # MCP — renders the same three sections without re-deriving date math.
    group = serializers.SerializerMethodField()
    server_version = serializers.IntegerField(read_only=True)
    url = serializers.SerializerMethodField()

    # Map of the ``_group_rank`` annotation (set by MeWorkView.get_queryset) to the
    # contributor-facing bucket name. Kept here so the rank ordering and the string
    # label share one source of truth.
    _GROUP_BY_RANK = {0: "today", 1: "this_sprint", 2: "upcoming"}

    def get_is_blocked(self, obj: Any) -> bool:
        return bool((getattr(obj, "blocked_reason", "") or "").strip())

    @extend_schema_field(serializers.DateField(allow_null=True))
    def get_scheduled_start(self, obj: Any) -> str | None:
        """Span start, falling back to ``early_start`` when the column is unset.

        ``scheduled_start`` is only written by a CPM run, and the column was added
        without a backfill, so an idle project's tasks carry ``early_finish`` but a
        null ``scheduled_start``. Sent as-is, that is a finish with no start, which
        a span-overlap client reads as open-ended and matches every past week. For
        a not-started task the two are equal (ADR-0752), and the server-side span
        readers (utilization, resource views) already use the same
        ``Coalesce("scheduled_start", "early_start")``, so this keeps one span rule.
        For an in-progress task whose ``scheduled_start`` is still unset (no CPM run
        since migration 0132), ``early_start`` is the remaining-work start, so the
        span start is approximate, the same approximation those readers make.
        """
        start = obj.scheduled_start or obj.early_start
        return start.isoformat() if start else None

    def get_blocked_age_seconds(self, obj: Any) -> int | None:
        """Whole seconds the task has been blocked (drives the My Work age badge)."""
        from trueppm_api.apps.projects.blocker_services import blocked_age_seconds

        return blocked_age_seconds(getattr(obj, "blocked_since", None))

    def get_group(self, obj: Any) -> str:
        # ``_group_rank`` is annotated by the view; default to "upcoming" for any
        # caller that bypasses the viewset (e.g. nested serialization in tests).
        return self._GROUP_BY_RANK.get(getattr(obj, "_group_rank", 2), "upcoming")

    def get_short_id_display(self, obj: Any) -> str:
        return format_short_id_display(obj.short_id, "T")

    def get_qualified_id(self, obj: Any) -> str:
        """Project-qualified reference, same form and fallback rule as TaskSerializer.

        ``project`` is ``select_related`` on ``MeWorkView.get_queryset``, so
        reading ``.code`` here is not an N+1.
        """
        display = self.get_short_id_display(obj)
        code = obj.project.code if obj.project_id else ""
        return f"{code}-{display}" if code and display else display

    def get_project_name(self, obj: Any) -> str:
        return str(obj.project.name)

    def get_program_id(self, obj: Any) -> str | None:
        # ``project.program_id`` is the FK column — no related-object load needed
        # to know whether a program exists. Returns null for an orphan project.
        program_id = obj.project.program_id
        return str(program_id) if program_id else None

    def get_program_name(self, obj: Any) -> str | None:
        # ``project__program`` is select_related in MeWorkView.get_queryset, so
        # reading ``.program`` here does not trigger a per-row query (no N+1).
        program = program_of(obj.project)
        return program.name if program else None

    def get_program_color(self, obj: Any) -> str | None:
        program = program_of(obj.project)
        return program.color if program else None

    def get_sprint_name(self, obj: Any) -> str | None:
        return obj.sprint.name if obj.sprint_id else None

    def get_due(self, obj: Any) -> str | None:
        d, _ = _resolve_due(obj)
        return d.isoformat() if d else None

    def get_due_source(self, obj: Any) -> str | None:
        _, source = _resolve_due(obj)
        return source

    def get_is_critical(self, obj: Any) -> bool:
        # Task.is_critical is nullable (computed by CPM; not all projects run
        # the engine). Coerce to false so the UI never has to handle null.
        return bool(obj.is_critical)

    def get_url(self, obj: Any) -> str:
        return f"/projects/{obj.project_id}/schedule?task={obj.id}"


def _resolve_due(task: Any) -> tuple[date | None, str | None]:
    """Return (date, source) where source is the cascade step that produced it.

    Cascade order matches ADR-0065:
        actual_finish → planned_start → sprint.finish_date → early_finish.

    Returns (None, None) if no candidate is present — surfaced as null in
    both fields so the UI knows there is no due date rather than guessing.
    """
    if getattr(task, "actual_finish", None) is not None:
        return task.actual_finish, "actual"
    if getattr(task, "planned_start", None) is not None:
        return task.planned_start, "planned"
    # A sprint-assigned task with no PM-committed start is due with its sprint. CPM
    # always writes a synthetic ``early_finish`` (sprint-floored, 1-day default
    # duration), so checking it first made every no-date sprint task read
    # "Due … (estimated)" from day 2 of an on-track sprint (#1780).
    sprint = getattr(task, "sprint", None)
    if sprint is not None and getattr(sprint, "finish_date", None) is not None:
        return sprint.finish_date, "sprint"
    if getattr(task, "early_finish", None) is not None:
        return task.early_finish, "estimated"
    return None, None


class MeWorkActiveSprintSerializer(serializers.Serializer[Any]):
    """Minimal active-sprint card for the My Work group header.

    Inlined into the ``/me/work/`` response so the page mount needs one
    round trip on mobile. Burndown, velocity, and capacity ratios live on
    the richer ``/me/active-sprints/`` endpoint — this view only carries
    what the section header needs (name, project, days remaining, count).
    """

    id = serializers.UUIDField(read_only=True)
    name = serializers.CharField(read_only=True)
    qualified_id = serializers.SerializerMethodField(
        help_text="Project-qualified sprint reference, such as PLAT-SP-3."
    )
    project_id = serializers.UUIDField(read_only=True)
    project_name = serializers.SerializerMethodField()
    finish_date = serializers.DateField(read_only=True)
    days_remaining = serializers.SerializerMethodField()
    task_count = serializers.IntegerField(read_only=True)

    def get_qualified_id(self, obj: Any) -> str:
        # ``project`` is already read for ``project_name``, so this adds no query.
        return format_qualified_ref(obj.project.code, format_short_id_display(obj.short_id, "SP"))

    def get_project_name(self, obj: Any) -> str:
        return str(obj.project.name)

    def get_days_remaining(self, obj: Any) -> int:
        from trueppm_api.apps.projects.sprint_state import sprint_days_left

        today = _context_today(cast("dict[str, Any]", self.context), obj.project_id, obj.project)
        # This field predates "ended, not closed" and is non-null, so an overdue sprint is 0.
        return sprint_days_left(obj.finish_date, today) or 0


@extend_schema_serializer(component_name="ActiveSprintCardSprint")
class _ActiveSprintCardSprintSerializer(serializers.Serializer[Any]):
    """Burndown snapshot block nested in each ``/me/active-sprints/`` card (#230)."""

    id = serializers.UUIDField()
    name = serializers.CharField()
    short_id_display = serializers.CharField()
    qualified_id = serializers.CharField()
    start_date = serializers.DateField()
    finish_date = serializers.DateField()
    day = serializers.IntegerField()
    total = serializers.IntegerField()
    remaining_points = serializers.IntegerField()
    committed_points = serializers.IntegerField()
    trend_pts = serializers.IntegerField()


@extend_schema_serializer(component_name="ActiveSprintCardVelocity")
class _ActiveSprintCardVelocitySerializer(serializers.Serializer[Any]):
    """Rolling-velocity forecast block nested in each ``/me/active-sprints/`` card.

    The three point figures are nulled — not withheld — when the caller is below
    the project's velocity audience (ADR-0104 §2.1, #2895); ``velocity_suppressed``
    is what distinguishes that from a team with no closed sprints yet.
    """

    rolling_avg_points = serializers.FloatField(allow_null=True)
    forecast_range_low = serializers.FloatField(allow_null=True)
    forecast_range_high = serializers.FloatField(allow_null=True)
    velocity_suppressed = serializers.BooleanField(
        help_text=(
            "True when the ADR-0104 velocity gate stripped this project's point "
            "figures for the caller. False when the nulls mean 'no velocity data "
            "yet' instead."
        ),
    )


class MeActiveSprintCardSerializer(serializers.Serializer[Any]):
    """One per-project card for ``GET /api/v1/me/active-sprints/`` (#230, #2127).

    Response-schema shape only: the view assembles plain dicts, so this exists to
    give drf-spectacular an accurate typed array (the endpoint returns a bare list
    of these, not a paginated envelope).
    """

    project_id = serializers.UUIDField()
    project_name = serializers.CharField()
    sprint = _ActiveSprintCardSprintSerializer()
    capacity_ratio = serializers.FloatField()
    capacity_label = serializers.CharField()
    velocity = _ActiveSprintCardVelocitySerializer()


class OmniSearchResultSerializer(serializers.Serializer[Any]):
    """One agile-vocabulary result row for ``GET /api/v1/me/search/`` (ADR-0508 D4, #2103).

    Response-schema shape only: :class:`~trueppm_api.apps.projects.views.MeSearchView`
    assembles plain dicts from two heterogeneous sources — committed ``Task`` rows of
    type EPIC/STORY/TASK (project-scoped) and program ``BacklogItem`` intake rows
    (program-scoped) — so this serializer exists to give the merged, paginated payload
    an accurate typed row for drf-spectacular and the hand-maintained web types.

    The breadcrumb is deliberately **agile vocabulary** — program / project / parent
    epic names — and never a WBS code (the Product-Owner persona's hard-NO, ADR-0508
    §Constraints). ``kind`` distinguishes a committed task (``"task"``) from a backlog
    intake item (``"backlog_item"``) so the client can route to the schedule drawer or
    the program backlog respectively; ``type`` carries the agile taxonomy value
    (``epic`` / ``story`` / ``task`` …) for the "Epic ▸ Story" label. ``project_*`` is
    null for a backlog item (it lives at the program level, un-pulled to any project);
    ``parent_epic_*`` is populated only for a story grouped under an epic.
    """

    id = serializers.UUIDField()
    # Plain CharField (not ChoiceField) deliberately: a ChoiceField would emit a
    # ``KindEnum`` component that collides with the existing AssetItem ``kind`` enum
    # (file/link) and force drf-spectacular to rename both. The two values are
    # documented in the ``help_text`` instead. Values: ``task`` | ``backlog_item``.
    kind = serializers.CharField(
        help_text="Result source: 'task' (committed schedule task) or 'backlog_item'.",
    )
    type = serializers.CharField()
    title = serializers.CharField()
    program_id = serializers.UUIDField(allow_null=True)
    program_name = serializers.CharField(allow_null=True)
    project_id = serializers.UUIDField(allow_null=True)
    project_name = serializers.CharField(allow_null=True)
    parent_epic_id = serializers.UUIDField(allow_null=True)
    parent_epic_name = serializers.CharField(allow_null=True)


# ---------------------------------------------------------------------------
# Inbound task-sync — ADR-0068 / issue #500
# ---------------------------------------------------------------------------


class ProjectDetailSerializer(ProjectSerializer):
    """Project detail response with inbound-sync triage fields.

    Adds ``unresolved_assignee_count`` so PMs have a single-number signal that
    inbound pushes are landing in the pending-assignee queue (Sarah's VoC 🟡).
    Backed by the partial index ``inbound_link_pending_idx`` — O(log n) per
    project regardless of total inbound-link count.

    List responses keep the base ``ProjectSerializer`` (no count) so the
    project list stays cheap.
    """

    unresolved_assignee_count = serializers.SerializerMethodField()
    start_floor = serializers.SerializerMethodField()
    data_date = serializers.SerializerMethodField()
    # Read-only: ``recalculated_at`` is stamped by the CPM recalc task and
    # ``is_sample`` by the seed importer — never client-writable. The web shows a
    # "recalculating" badge while a freshly-imported sample's first CPM pass is
    # still pending (recalculated_at is null), and a per-project demo indicator
    # when is_sample (#1053). ``program_detail`` gives that indicator the program
    # name for its "part of …" link.
    # ``allow_null`` so the schema matches the null emitted before the first CPM
    # pass stamps a timestamp (#2127).
    recalculated_at = serializers.DateTimeField(read_only=True, allow_null=True)
    # Set when the latest recalculation failed and cleared by the next success
    # (#5186): non-null means the dates on this project are the last ones that
    # computed, not current. Exposed to every role that can read the project; the
    # reason is not, it stays in the Admin-only dead-letter detail.
    schedule_failed_at = serializers.DateTimeField(
        read_only=True,
        allow_null=True,
        help_text=(
            "When the latest schedule recalculation failed; null once one succeeds. "
            "While set, the task dates are the last ones that computed, not current."
        ),
    )
    is_sample = serializers.BooleanField(read_only=True)
    program_detail = serializers.SerializerMethodField()
    my_facets = serializers.SerializerMethodField()
    retired_key_count = serializers.SerializerMethodField()
    scheduling_calendar = serializers.SerializerMethodField()

    class Meta(ProjectSerializer.Meta):
        fields = [
            *ProjectSerializer.Meta.fields,
            "unresolved_assignee_count",
            "start_floor",
            "data_date",
            "recalculated_at",
            "schedule_failed_at",
            "is_sample",
            "program_detail",
            "my_facets",
            "retired_key_count",
            "scheduling_calendar",
        ]

    @extend_schema_field(serializers.DateField())
    def get_data_date(self, obj: Project) -> str:
        """The data date the next CPM pass will use (#5212): ``status_date``, else today
        in the project's own time zone.

        The Schedule's drag and keyboard preview floors not-started work at this date.
        Computing the ``?? today`` half on the client used the browser's UTC date, which
        disagrees with the server's project-local today for the hours between local
        evening and UTC midnight (or local morning, east of UTC), so the preview floored
        a task a day off and the bar snapped on commit. Serving the resolved value keeps
        one rule. Detail-only; ``project_today`` caches the resolved zone on the
        instance, so this costs at most the one workspace read it already needs.
        """
        from trueppm_api.apps.scheduling.services import resolve_cpm_status_date

        return resolve_cpm_status_date(obj).isoformat()

    @extend_schema_field(SchedulingCalendarSerializer)
    def get_scheduling_calendar(self, obj: Project) -> dict[str, Any]:
        """The composed calendar this project's CPM pass schedules with (#4170).

        Feeds the Schedule's drag/resize/keyboard preview so it steps through the
        project's real working days and holidays instead of a fixed Mon-Fri week
        (ADR-0784 amendment). Detail-only: it inlines exception dates, which the
        project list must not pay for on every row. The viewset prefetches
        ``calendar_layers__calendar__exceptions`` on retrieve, so this adds no
        per-exception query.
        """
        from trueppm_api.apps.scheduling.calendars import scheduling_calendar_payload

        return scheduling_calendar_payload(obj)

    @extend_schema_field(serializers.IntegerField(allow_null=True))
    def get_retired_key_count(self, obj: Project) -> int | None:
        """Retired keys this project holds (ADR-1237 threat model: cap of 10).

        The settings page makes the key field read-only at the cap rather than
        letting the user type a rename the server will refuse. Backed by the
        viewset's retrieve-only ``_retired_key_count`` Subquery annotation
        (perf-check: a live ``.count()`` per detail retrieve) — ``None`` if the
        annotation is absent, so this never issues a query of its own.
        """
        return getattr(obj, "_retired_key_count", None)

    def get_my_facets(self, obj: Project) -> dict[str, bool]:
        """The requesting user's own team facets on this project (#1095).

        Returns ``{"is_scrum_master": bool, "is_product_owner": bool}`` — the
        caller's two-axis RBAC facets (ADR-0078) resolved against the project's
        default team. The web uses this to render-gate Product-Owner / Scrum-Master
        controls (e.g. the backlog auto-rank + reorder affordances) without a
        separate round-trip. Both False for an anonymous caller, a non-member, or a
        member whose project access was revoked (#3386) — the render-gate therefore
        matches what the write gates will actually allow, which is the ADR-0133
        "one rule, called twice" property applied to the facet axis.

        Detail-only (never on the list serializer) to keep the project list cheap —
        one membership lookup per project would be an N+1 on a list response.
        """
        from trueppm_api.apps.teams.services import user_facets

        request = self.context.get("request")
        user = getattr(request, "user", None) if request else None
        if user is None or not getattr(user, "is_authenticated", False):
            return {"is_scrum_master": False, "is_product_owner": False}
        return user_facets(user, obj.id)

    def get_program_detail(self, obj: Project) -> dict[str, str | int | None] | None:
        """The project's program as ``{id, name, sample_days_stale}`` for the demo strip.

        Detail-only serializer (single object), so the ``obj.program`` access is
        not the N+1 risk it would be on the list serializer.

        ``sample_days_stale`` (#3481) lets the per-project indicator say the demo's
        dates have drifted without a second request. It is a cue only — the strip
        never carries the shift control itself, exactly as it never carries the
        teardown: notice in many places, act in one. Null for a non-sample program
        and for a sample with no recorded anchor.
        """
        program = program_of(obj)
        if program is None:
            return None
        if _is_workspace_non_member_read(self.context, obj) and not _program_name_visible(
            self.context, program
        ):
            # ADR-1434 §4: a WORKSPACE project must not leak a PRIVATE program's name
            # to a caller who is a member of neither.
            return None
        return {
            "id": str(program.pk),
            "name": program.name,
            "sample_days_stale": program.sample_days_stale,
        }

    def get_start_floor(self, obj: Project) -> str:
        """First working day on or after ``start_date`` — the effective schedule
        floor (#884).

        The CPM engine floors every task's ``early_start`` here, so the web
        client uses this (not the literal ``start_date``) for its pre-emptive
        before-start prompt and its "snap to project start" target. Equal to
        ``start_date`` when the start is already a working day.
        """
        from trueppm_api.apps.projects.utilization import first_working_day

        return first_working_day(obj).isoformat()

    def get_unresolved_assignee_count(self, obj: Project) -> int:
        # Prefer the queryset annotation (ProjectViewSet.get_queryset on retrieve,
        # #821); fall back to a live COUNT when the serializer is used outside that
        # viewset (e.g. directly in tests or another caller).
        annotated = getattr(obj, "unresolved_assignee_count", None)
        if annotated is not None:
            return int(annotated)
        return InboundTaskLink.objects.filter(
            project=obj,
            is_deleted=False,
            pending_assignee_email__isnull=False,
        ).count()


class ProjectApiTokenSerializer(serializers.ModelSerializer[ProjectApiToken]):
    """Read-only serializer for the list/detail token views.

    ``token_hash`` and the raw token are never exposed.  Clients see
    ``token_prefix`` only — enough to identify which token is which without
    revealing the secret.
    """

    is_revoked = serializers.SerializerMethodField()

    class Meta:
        model = ProjectApiToken
        fields = [
            "id",
            "project",
            "program",
            "name",
            "token_prefix",
            "status_map",
            "scopes",
            "created_by",
            "created_at",
            "last_used_at",
            "revoked_at",
            "is_revoked",
        ]
        read_only_fields = fields

    def get_is_revoked(self, obj: ProjectApiToken) -> bool:
        return obj.revoked_at is not None


_RAW_TOKEN_HELP = (
    "The raw bearer token. Returned once, in this creation response only; it is never "
    "stored or shown again, so copy it now. List and detail reads carry "
    "`token_prefix` instead."
)


class ProjectApiTokenMintedSerializer(ProjectApiTokenSerializer):
    """201 body of a project or program token mint: the read shape plus the raw token."""

    token = serializers.CharField(read_only=True, help_text=_RAW_TOKEN_HELP)

    class Meta(ProjectApiTokenSerializer.Meta):
        fields = [*ProjectApiTokenSerializer.Meta.fields, "token"]
        read_only_fields = fields


def _normalize_token_scopes(value: list[str]) -> list[str]:
    """De-dupe a requested scope list, default it, and reject the incoherent pair.

    Shared by ``ProjectApiTokenCreateSerializer`` and ``MyApiTokenCreateSerializer`` —
    both mint into the same ``ApiToken.scopes`` column, and both must produce a row
    that resolves unambiguously through
    :func:`~trueppm_api.apps.projects.models.is_agent_token`. Duplicating the rule in
    two copies is what let the two paths drift in the first place.

    An explicit empty list collapses to ``api:full``, matching the model default so
    a caller that sends ``[]`` behaves like one that omits the field. ``ChoiceField``
    has already rejected anything outside the allowed set, so only de-duping (order
    preserved) and the pair check remain.

    ``legacy:full`` + ``mcp:read`` together is rejected. The two scopes select mutually
    exclusive enforcement postures since #2877: ``mcp:read`` means "an agent —
    read-only, and every MCP consent control applies", ``legacy:full`` means "the
    owner's own credential — writes allowed, agent controls do not apply". A token
    carrying both asks for both, and resolves to full authority. That was previously
    accepted-but-meaningless (``legacy:full`` already granted everything ``mcp:read``
    does); it is now actively misleading, because the settings UI would label such a
    token "Read-only for AI assistants" while it wrote freely and ignored the
    instance kill switch.

    ``legacy:full`` is accepted and stored as sent (#4388): it is the same scope as
    ``api:full`` under its original name, and every check reads the two as one via
    :func:`~trueppm_api.apps.projects.models.has_full_scope`, so the pair check below
    covers either spelling.
    """
    if not value:
        return [SCOPE_API_FULL]
    deduped: dict[str, None] = {}
    for scope in value:
        deduped.setdefault(scope, None)
    if SCOPE_API_READ in deduped and len(deduped) > 1:
        # Checked first so every pair that names api:read gets this message. A row
        # mixing it with the full scope would resolve to full authority, which is the
        # opposite of what asking for a read-only token means (ADR-1722).
        raise serializers.ValidationError(
            f"{SCOPE_API_READ!r} cannot be combined with any other scope. It is a "
            "read-only credential for one project or program. Mint a separate token "
            "for anything else."
        )
    if has_full_scope(deduped) and SCOPE_MCP_READ in deduped:
        raise serializers.ValidationError(
            f"{SCOPE_API_FULL!r} (or {SCOPE_LEGACY_FULL!r}) and {SCOPE_MCP_READ!r} "
            "cannot be combined — a "
            "token is either a full-access credential that acts as its owner or a "
            "read-only agent credential. Pick one."
        )
    if SCOPE_WEBHOOKS_MANAGE in deduped and len(deduped) > 1:
        # webhooks:manage selects a third posture (#2414): a narrow write credential
        # confined to the webhook routes. Adding any other scope would either be
        # redundant (the full scope already subsumes it) or contradictory (mcp:read is
        # an agent posture), and a row mixing them resolves to full authority, so the
        # least-privilege intent of asking for this scope would silently not hold.
        raise serializers.ValidationError(
            f"{SCOPE_WEBHOOKS_MANAGE!r} cannot be combined with any other scope — it is "
            "a narrow credential for webhook management only. Mint a separate token "
            "for anything else."
        )
    return list(deduped)


def _validate_read_token_expiry(scopes: list[str], expires_at: Any) -> None:
    """Enforce the read-scope blast-radius bound (#1713, #2764, ADR-1722).

    Shared by ``ProjectApiTokenCreateSerializer`` and
    ``MyApiTokenCreateSerializer``: any token carrying the ``mcp:read`` scope
    must have a non-null ``expires_at`` (#1713) that is also no further out
    than ``MCP_READ_TOKEN_MAX_EXPIRY_DAYS`` (#2764) — without the ceiling a
    caller could mint an effectively non-expiring token (e.g.
    ``expires_at=9999-01-01``) and defeat the "leaked read credential is
    self-limiting" intent the null check exists for. ``legacy:full`` tokens
    are unaffected by either check. ``api:read`` follows the same rule.
    """
    if SCOPE_MCP_READ in scopes:
        scope, max_days = SCOPE_MCP_READ, MCP_READ_TOKEN_MAX_EXPIRY_DAYS
    elif SCOPE_API_READ in scopes:
        scope, max_days = SCOPE_API_READ, API_READ_TOKEN_MAX_EXPIRY_DAYS
    else:
        return
    if expires_at is None:
        raise serializers.ValidationError(
            {"expires_at": f"expires_at is required for an {scope} token."}
        )
    max_expires_at = timezone.now() + timedelta(days=max_days)
    if expires_at > max_expires_at:
        raise serializers.ValidationError(
            {"expires_at": f"expires_at must be within {max_days} days for an {scope} token."}
        )


class _TokenNameAndExpiryValidationMixin:
    """``validate_name``/``validate_expires_at`` shared by every API-token mint
    serializer (#3903): trim and require the name, and refuse an
    ``expires_at`` already in the past — a token that would be dead on
    arrival.
    """

    def validate_name(self, value: str) -> str:
        value = value.strip()
        if not value:
            raise serializers.ValidationError("name is required.")
        return value

    def validate_expires_at(self, value: Any) -> Any:
        if value is not None and value <= timezone.now():
            raise serializers.ValidationError("expires_at must be in the future.")
        return value


class ProjectApiTokenCreateSerializer(
    _TokenNameAndExpiryValidationMixin, serializers.ModelSerializer[ProjectApiToken]
):
    """Write serializer for minting a new token.

    Accepts ``name``, optional ``status_map``, and optional ``scopes`` — the raw
    token is generated server-side and returned to the caller once via a separate
    response shape (see ``ProjectApiTokenViewSet.create``).  ``status_map`` and
    ``scopes`` are immutable after creation by design; this serializer is the only
    code path that writes them.  Omitting ``scopes`` (or sending an empty list)
    mints a full-access ``legacy:full`` token, preserving pre-scopes behavior.

    ``mcp:read`` is rejected here (#2890): a token minted at project or program
    scope has a null ``owner``, and the MCP read surface admits owner-scoped
    (personal) tokens only (``TokenIsOwnerScoped``, #1712). Personal tokens are
    minted from ``/api/v1/me/api-tokens/`` (``MyApiTokenCreateSerializer``).
    """

    scopes = serializers.ListField(
        child=serializers.ChoiceField(choices=API_TOKEN_SCOPES),
        required=False,
        help_text="Capabilities to grant. Defaults to ['api:full'] "
        "(full access). 'mcp:read' is NOT available here — the MCP read "
        "surface accepts only owner-scoped (personal) tokens, so mint one "
        "from POST /api/v1/me/api-tokens/ instead. Send ['webhooks:manage'] "
        "to mint a token that manages this project's (or program's) outbound "
        "webhooks only — create, read, update, delete, test ping and replay, "
        "never the delivery log — under your own live role; it cannot be "
        "combined with another scope. Send ['api:read'] to mint a read-only "
        "token for this project or program; it requires a non-null expires_at "
        "and cannot be combined with another scope.",
    )
    expires_at = serializers.DateTimeField(
        required=False,
        allow_null=True,
        help_text="Optional expiry. Required (non-null, in the future, and no "
        f"more than {MCP_READ_TOKEN_MAX_EXPIRY_DAYS} days out) for any token "
        "carrying the 'api:read' scope so a leaked read token cannot live "
        "forever; optional for every other scope.",
    )

    class Meta:
        model = ProjectApiToken
        fields = ["name", "status_map", "scopes", "expires_at"]

    def validate_scopes(self, value: list[str]) -> list[str]:
        return _normalize_token_scopes(value)

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # Blast-radius bound (#1713, #2764): a token that can read via the MCP
        # surface must expire, and within a bounded horizon, so a leaked
        # mcp:read credential is self-limiting. Enforced at mint time (here)
        # rather than as a DB constraint so legacy:full sync tokens — which
        # legitimately never expire — are unaffected. ``scopes`` may be absent
        # (defaults to legacy:full) so read it defensively.
        scopes = attrs.get("scopes") or [SCOPE_API_FULL]
        # This endpoint mints project- and program-scoped tokens, whose ``owner``
        # is null by construction. ``TokenIsOwnerScoped`` (#1712) refuses exactly
        # those on the MCP read surface — a project token carries no pk on a
        # collection tool, so accepting one would let it read the minter's whole
        # membership. So an mcp:read token minted here can read nothing at all: it
        # 401s the MCP server at boot, and the read-only scope satisfies no write
        # path either. Refusing it up front, naming the endpoint that does work, is
        # the difference between a 400 the caller can act on and a credential that
        # looks minted and fails later with no way to debug it (#2890).
        # ``webhooks:manage`` IS accepted here (#2414, ADR-1536). The token resolves
        # request.user to its minter, so on its own it would reach every project the
        # minter administers; WebhookManageApiTokenAuthentication closes that by
        # admitting it only on the webhook routes of the exact project or program it
        # is bound to (any other URL is a 401 before a permission runs). The
        # combine-refusal in ``_normalize_token_scopes`` still keeps it the token's
        # only scope. No expiry is required, matching the personal path.
        if SCOPE_MCP_READ in scopes:
            raise serializers.ValidationError(
                {
                    "scopes": (
                        "'mcp:read' is not available on a project or program token. "
                        "The MCP read surface accepts only personal tokens — mint one "
                        "from Personal Settings -> API tokens "
                        "(POST /api/v1/me/api-tokens/)."
                    )
                }
            )
        _validate_read_token_expiry(scopes, attrs.get("expires_at"))
        return attrs

    def validate_status_map(self, value: dict[str, str]) -> dict[str, str]:
        if not isinstance(value, dict):
            raise serializers.ValidationError("status_map must be an object.")
        # ON_HOLD is legacy and refused on every task write (#1781), so a new token
        # may not map an external status to it either.
        valid_statuses = set(TaskStatus.values) - {TaskStatus.ON_HOLD.value}
        for ext_status, internal in value.items():
            if not isinstance(ext_status, str) or not isinstance(internal, str):
                raise serializers.ValidationError("status_map keys and values must be strings.")
            if internal not in valid_statuses:
                raise serializers.ValidationError(
                    f"status_map value {internal!r} is not a valid TaskStatus.  "
                    f"Valid values: {sorted(valid_statuses)}"
                )
        return value


class MyApiTokenSerializer(serializers.ModelSerializer[ProjectApiToken]):
    """Read serializer for a user's own Personal Access Tokens (ADR-0214).

    Scoped to ``/api/v1/me/api-tokens/`` — the owner is always the requesting user
    so it is not exposed. The raw token and ``token_hash`` are never serialized;
    the caller sees ``token_prefix`` only (enough to tell tokens apart) plus the
    lifecycle state it needs to render the list (expiry, revocation, last use).
    """

    is_revoked = serializers.SerializerMethodField()
    is_expired = serializers.SerializerMethodField()

    class Meta:
        model = ProjectApiToken
        fields = [
            "id",
            "name",
            "token_prefix",
            "scopes",
            "created_at",
            "last_used_at",
            "expires_at",
            "revoked_at",
            "is_revoked",
            "is_expired",
        ]
        read_only_fields = fields

    def get_is_revoked(self, obj: ProjectApiToken) -> bool:
        return obj.revoked_at is not None

    def get_is_expired(self, obj: ProjectApiToken) -> bool:
        return obj.is_expired


class MyApiTokenMintedSerializer(MyApiTokenSerializer):
    """201 body of a personal token mint: the read shape plus the raw token."""

    token = serializers.CharField(read_only=True, help_text=_RAW_TOKEN_HELP)

    class Meta(MyApiTokenSerializer.Meta):
        fields = [*MyApiTokenSerializer.Meta.fields, "token"]
        read_only_fields = fields


class MyApiTokenCreateSerializer(
    _TokenNameAndExpiryValidationMixin, serializers.ModelSerializer[ProjectApiToken]
):
    """Write serializer for minting a Personal Access Token (ADR-0214).

    Accepts ``name`` (required), an optional ``expires_at``, and an optional
    ``scopes`` list. Scopes default to ``['legacy:full']`` (a full-access PAT that
    acts as the user — the historical behavior), but the MCP read server needs a
    read-only personal token, so ``['mcp:read']`` is accepted here (#1712/#1713):
    the MCP read surface admits only owner-scoped tokens, and mcp:read cannot
    write. Any ``mcp:read`` token must carry a non-null ``expires_at`` no more than
    ``MCP_READ_TOKEN_MAX_EXPIRY_DAYS`` days out (#2764), so a leaked read
    credential is self-limiting. The raw token is generated in the viewset and
    returned once via a separate response shape.
    """

    scopes = serializers.ListField(
        child=serializers.ChoiceField(choices=API_TOKEN_SCOPES),
        required=False,
        help_text="Capabilities to grant. Defaults to ['api:full'] "
        "(full access, acts as you). Send ['mcp:read'] to mint a read-only "
        "personal token for the MCP server; an mcp:read token requires a "
        "non-null expires_at. Send ['webhooks:manage'] to mint a narrow token "
        "that can create, read, update, delete and test outbound webhooks (not "
        "their delivery log) and nothing else; it cannot be combined with "
        "another scope. The same scope is also available on a project or program "
        "token, bound to that one project or program.",
    )

    class Meta:
        model = ProjectApiToken
        fields = ["name", "expires_at", "scopes"]

    def validate_scopes(self, value: list[str]) -> list[str]:
        return _normalize_token_scopes(value)

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # Blast-radius bound (#1713, #2764): an mcp:read personal token must
        # expire, and within a bounded horizon, so a leaked read credential is
        # self-limiting. Legacy:full PATs keep the optional-expiry behavior
        # (backward-safe).
        scopes = attrs.get("scopes") or [SCOPE_API_FULL]
        # api:read is bound to one project or program, and a personal token is bound to
        # neither, so it would authenticate nowhere (ADR-1722). Say so at mint time.
        if SCOPE_API_READ in scopes:
            raise serializers.ValidationError(
                {
                    "scopes": (
                        "'api:read' is not available on a personal token. Mint it on the "
                        "project or program it should read, from that project's or "
                        "program's Settings -> Integrations."
                    )
                }
            )
        _validate_read_token_expiry(scopes, attrs.get("expires_at"))
        return attrs


_INBOUND_SOURCE_PATTERN = re.compile(r"^[a-z][a-z0-9_]{0,31}$")


class InboundTaskSyncPayloadSerializer(serializers.Serializer[Any]):
    """Validates the inbound push payload.

    Loose by design: most fields are optional so a wide range of external
    sources can integrate without re-shaping their data.  Strict only on the
    identifiers (``source``, ``external_id``) and on the assignee email
    format.
    """

    # ``source`` collides with the base Field's ``source`` attribute (used for
    # ModelSerializer's model-field mapping); we genuinely want a payload key
    # named "source", so silence mypy here only.
    source = serializers.CharField(max_length=32)  # type: ignore[assignment]
    external_id = serializers.CharField(max_length=255)
    name = serializers.CharField(max_length=512, required=False, allow_blank=True)
    # 100 KB cap matches the practical ceiling Jira/Linear apply to descriptions
    # and prevents an integration with a misconfigured token from inflating
    # storage or response sizes with megabyte-scale bodies.
    description = serializers.CharField(required=False, allow_blank=True, max_length=100_000)
    status = serializers.CharField(max_length=64, required=False, allow_blank=True)
    assignee_email = serializers.EmailField(required=False, allow_blank=True)
    story_points = serializers.IntegerField(required=False, min_value=0, max_value=999)
    external_url = serializers.URLField(max_length=2000, required=False, allow_blank=True)
    parent_external_id = serializers.CharField(
        max_length=255,
        required=False,
        allow_blank=True,
    )

    def validate_source(self, value: str) -> str:
        # Lowercase ASCII letters, digits, underscore; starts with a letter.
        # Matches the ADR-0049 ProviderRegistry CharField shape (max_length=32).
        if not _INBOUND_SOURCE_PATTERN.match(value):
            raise serializers.ValidationError(
                "source must match [a-z][a-z0-9_]{0,31} — "
                "lowercase ASCII letter followed by letters, digits, or underscores."
            )
        return value

    def validate_external_id(self, value: str) -> str:
        value = value.strip()
        if not value:
            raise serializers.ValidationError("external_id is required.")
        return value


class InboundTaskSyncResultSerializer(serializers.Serializer[Any]):
    """Response shape for the inbound task-sync push (``POST .../task-sync/``).

    Read-only — describes the upsert result so SDK clients have a typed body.
    ``created`` is ``True`` when the push created a new task (HTTP 201) and
    ``False`` on an idempotent re-push that updated an existing task (HTTP 200).
    """

    task_id = serializers.UUIDField(help_text="UUID of the upserted task.")
    short_id = serializers.CharField(help_text="Human-readable short id, e.g. `TSK-42`.")
    created = serializers.BooleanField(
        help_text="True if a new task was created (201); False on idempotent update (200)."
    )
    assignee_resolved = serializers.BooleanField(
        help_text="True if `assignee_email` matched a project member and was linked."
    )
    warnings = serializers.ListField(
        child=serializers.CharField(),
        required=False,
        help_text=(
            "Non-fatal notes about this push; absent when there are none. Today only: "
            "the task was not attached under its parent because the parent drives a "
            "Start-to-Start or Start-to-Finish link and a summary may not (ADR-0370), "
            "so it was added to the backlog instead."
        ),
    )


# Batch cap for the inbound CI acceptance-result endpoint (ADR-0148). Bounds the
# per-request work (one DB read + up to N writes) so a misconfigured CI token
# cannot push an unbounded body. A larger result set chunks into multiple requests
# (the AcceptanceResultThrottle backfill window absorbs the burst).
ACCEPTANCE_RESULT_BATCH_CAP = 200


class AcceptanceResultItemSerializer(serializers.Serializer[Any]):
    """One CI-reported acceptance-test outcome (ADR-0148).

    ``criterion_id`` is the AcceptanceCriterion UUID — matching by the stable PK
    means no external-ref column and therefore no migration. ``passed`` is the test
    verdict that flips ``met``.
    """

    criterion_id = serializers.UUIDField()
    passed = serializers.BooleanField()


class AcceptanceResultIngestSerializer(serializers.Serializer[Any]):
    """Validates the inbound CI acceptance-result batch (ADR-0148).

    Body shape ``{"results": [{"criterion_id": <uuid>, "passed": <bool>}, ...]}``.
    Capped at ``ACCEPTANCE_RESULT_BATCH_CAP`` items per request and rejects a
    payload that names the same criterion twice (an ambiguous double verdict).
    """

    results = serializers.ListField(
        child=AcceptanceResultItemSerializer(),
        allow_empty=False,
        max_length=ACCEPTANCE_RESULT_BATCH_CAP,
    )

    def validate_results(self, value: list[dict[str, Any]]) -> list[dict[str, Any]]:
        ids = [item["criterion_id"] for item in value]
        if len(ids) != len(set(ids)):
            raise serializers.ValidationError(
                "results contains the same criterion_id more than once."
            )
        return value


class ApiTokenAuditEntrySerializer(serializers.ModelSerializer[ApiTokenAuditEntry]):
    """Read-only serializer for the per-project audit log.

    Callers MUST construct this from a queryset with
    ``.select_related("actor", "token")`` — ``get_actor_email`` accesses
    ``obj.actor.email`` and will issue one extra query per row otherwise.
    ``ApiTokenAuditView.get_queryset`` provides this; other call sites must
    match the pattern.
    """

    actor_email = serializers.SerializerMethodField()

    class Meta:
        model = ApiTokenAuditEntry
        fields = [
            "id",
            "token",
            "token_prefix",
            "actor",
            "actor_email",
            "action",
            "source_ip",
            "detail",
            "created_at",
        ]
        read_only_fields = fields

    def get_actor_email(self, obj: ApiTokenAuditEntry) -> str | None:
        if obj.actor is None:
            return None
        return str(obj.actor.email)

    def to_representation(self, instance: ApiTokenAuditEntry) -> dict[str, Any]:
        data = super().to_representation(instance)
        # source_ip reveals integration infrastructure topology (Jira egress IPs,
        # webhook relay addresses). Restrict to Project Manager+ callers only.
        #
        # Owner-scoped rows are exempt (#2878). Those record a *person's own* personal
        # access tokens, `project`/`program` are null, and `MyApiTokenAuditView` already
        # confines the queryset to `owner=request.user` — so the address being disclosed
        # is the requester's own, from their own credential's lifecycle. There is no
        # integration topology to protect. Without this branch the role lookup runs as
        # `_membership_role(request, None)`, which can never resolve, so every row on that
        # endpoint returned `source_ip: null` for every caller including its owner —
        # making the field a hard-coded null while the schema declared it and the docs
        # promised "with who did it, from which IP". It also wasted one guaranteed-empty
        # ProjectMembership query per request.
        if instance.owner_id is not None:
            return data
        request = self.context.get("request")
        if request is not None:
            from trueppm_api.apps.access.models import Role
            from trueppm_api.apps.access.permissions import (
                _membership_role,
                _program_membership_role,
            )

            # Program-scoped rows carry `project_id = None` too, so resolving them
            # through `_membership_role` produced the same guaranteed-`None` role and
            # blanked `source_ip` for every caller on `ProgramApiTokenAuditView`,
            # including a Program Admin. Route each row through the ladder that matches
            # its own scope (#2878).
            if instance.program_id is not None:
                role = _program_membership_role(request, instance.program_id)
            else:
                role = _membership_role(request, instance.project_id)
            if role is None or role < Role.ADMIN:
                data["source_ip"] = None
        return data


# ---------------------------------------------------------------------------
# Task collaboration serializers — ADR-0075 (#310 #311)
# ---------------------------------------------------------------------------


# Locked constraints from ADR-0075 threat-model pass.
MAX_ATTACHMENT_SIZE_BYTES = 100 * 1024 * 1024  # 100 MB (constraint #4)
# The historic hardcoded allow-list is now the system *seed* default for the
# inheritable attachment policy (ADR-0153, #976). Aliased from the single source
# of truth so the Workspace column default and this gate can never drift. Used as
# the fallback when no per-project policy is in the serializer context.
ALLOWED_ATTACHMENT_MIMES = SYSTEM_DEFAULT_ATTACHMENT_TYPES
MAX_COMMENT_BODY_CHARS = 10_000  # constraint #3
COMMENT_EDIT_WINDOW_SECONDS = 15 * 60  # constraint #11
ALLOWED_REACTION_EMOJI = frozenset({"👍"})  # 0.2 allow-list; expands in 0.3

# Task notes (ADR-0143, #740) — mirror the comment caps/window.
MAX_NOTE_BODY_CHARS = 10_000
NOTE_EDIT_WINDOW_SECONDS = 15 * 60


@extend_schema_serializer(component_name="MentionAuthorMini")
class _MentionAuthorMiniSerializer(serializers.Serializer[Any]):
    """Inline read-only user summary used across attachment + comment serializers."""

    id = serializers.UUIDField(read_only=True)
    username = serializers.CharField(read_only=True)
    display_name = serializers.SerializerMethodField()

    def get_display_name(self, obj: Any) -> str:
        name: str = obj.get_full_name() or obj.username
        return name


# Stored-XSS / header-injection guard for attachment filenames (#892).
# Replicated from trueppm_api.apps.msproject.views._sanitize_filename (#816):
# kept in-app rather than imported to avoid a projects->msproject module-load
# coupling (msproject.views imports projects lazily; the reverse at module load
# would be fragile). Allow-list is [A-Za-z0-9._\- ()]; anything else is replaced.
_ATTACHMENT_FILENAME_BANNED = re.compile(r"[^A-Za-z0-9._\- ()]")


def _sanitize_attachment_filename(raw: str) -> str:
    """Return a safe stored form of an attachment filename.

    ``file_name`` is echoed back verbatim in API responses (and ultimately the
    UI / Content-Disposition headers on download), so an unsanitized value lets
    an uploader smuggle HTML (stored XSS) or CRLF (header injection) through the
    original filename. Strips path components, replaces anything outside the
    printable-ASCII allow-list — which removes ``<>"`` and control characters
    including ``\\r``/``\\n`` — collapses whitespace runs, caps at 255 chars, and
    falls back to ``"upload"`` so the stored value is never empty.
    """
    name = os.path.basename(raw or "")
    name = _ATTACHMENT_FILENAME_BANNED.sub("_", name)
    name = re.sub(r"\s+", " ", name).strip()
    name = name[:255]
    return name or "upload"


class UnsupportedAttachmentMediaType(APIException):
    """A declared or sniffed attachment MIME is not on the allow-list (ADR-0075 #5).

    Raised instead of ``serializers.ValidationError`` so the response maps to
    ``415 Unsupported Media Type`` rather than the serializer default of
    ``400 Bad Request`` — the ADR's locked constraint is explicit ("unknown MIME
    = 415"). Not caught by ``Serializer.run_validation`` (which only intercepts
    ``ValidationError``/``DjangoValidationError``), so it propagates to DRF's
    global exception handler, which honors ``status_code`` on any
    ``APIException`` subclass.
    """

    status_code = status.HTTP_415_UNSUPPORTED_MEDIA_TYPE
    default_detail = "Unsupported attachment media type."
    default_code = "attachment_unsupported_mime"


# Magic-byte signatures for the attachment allow-list (#1003, revisited #573). The
# client-declared multipart Content-Type is attacker-controlled, so the allow-list
# check on ``file.content_type`` is advisory — a payload (HTML/SVG/polyglot) can
# pose as ``image/png`` and pass it. We sniff the real leading bytes and reject
# when they contradict the declared type. A pure-Python signature table is used
# rather than python-magic/libmagic: #573 (MED-1 follow-up to !306) proposed
# swapping in python-magic, but the security gap it targeted — trusting the
# client-declared Content-Type — was already closed here by #1003, and this
# table already sniffs the real bytes for the exact 7-entry ADR-0075 allow-list.
# Adding a libmagic binding on top would duplicate that coverage while handing
# attacker-controlled bytes to a C parser (libmagic's magic-number matcher has
# its own CVE history) for no net security gain on a closed, small allow-list.
# #573's remaining real gap — sniff mismatches returning 400 instead of the
# ADR's mandated 415 — is fixed below via ``UnsupportedAttachmentMediaType``.
# OOXML formats (XLSX/DOCX) are ZIP containers and share the ``PK`` signature; we
# verify the ZIP magic but do not distinguish the two (both are allow-listed).
_ATTACHMENT_MAGIC: dict[str, tuple[bytes, ...]] = {
    "application/pdf": (b"%PDF-",),
    "image/jpeg": (b"\xff\xd8\xff",),
    "image/png": (b"\x89PNG\r\n\x1a\n",),
    "image/webp": (b"RIFF",),  # plus "WEBP" at offset 8, checked below
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": (
        b"PK\x03\x04",
        b"PK\x05\x06",
        b"PK\x07\x08",
    ),
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": (
        b"PK\x03\x04",
        b"PK\x05\x06",
        b"PK\x07\x08",
    ),
}


def _sniff_attachment_content(file: Any, declared_mime: str) -> str | None:
    """Return an error message if the file's real bytes contradict ``declared_mime``.

    ``declared_mime`` has already passed the allow-list. For the binary types this
    checks the leading magic bytes; for ``text/csv`` (no binary signature) it
    rejects content that begins like markup or matches another format's magic so a
    HTML/SVG payload cannot be smuggled in as a CSV. Returns ``None`` when the
    content is consistent with the declared type. The file pointer is reset to 0
    so the subsequent ``.save()`` writes the full content.
    """
    try:
        head = file.read(16)
    except (AttributeError, OSError):
        return None  # non-seekable/odd file object — fall back to allow-list only
    finally:
        # Reset the pointer so the subsequent .save() writes the full content.
        with contextlib.suppress(AttributeError, OSError):
            file.seek(0)

    if not head:
        return "Uploaded file is empty."

    expected = _ATTACHMENT_MAGIC.get(declared_mime)
    if expected is not None:
        if not any(head.startswith(sig) for sig in expected):
            return f"File contents do not match the declared type {declared_mime!r}."
        if declared_mime == "image/webp" and head[8:12] != b"WEBP":
            return "File contents do not match the declared type 'image/webp'."
        return None

    # text/csv and any future signature-less allow-list entry: reject content that
    # opens like markup (HTML/XML/SVG) or carries another format's magic bytes.
    stripped = head.lstrip(b"\xef\xbb\xbf").lstrip()  # drop UTF-8 BOM + leading whitespace
    if stripped[:1] == b"<":
        return f"File contents do not match the declared type {declared_mime!r}."
    for signatures in _ATTACHMENT_MAGIC.values():
        if any(head.startswith(sig) for sig in signatures):
            return f"File contents do not match the declared type {declared_mime!r}."
    return None


class TaskAttachmentSerializer(serializers.ModelSerializer[TaskAttachment]):
    """File-XOR-URL attachment on a task.

    Multipart uploads are accepted via `file`; pinned external links use
    `external_url`. Exactly one must be set per request — the DB CheckConstraint
    matches but this serializer surfaces a friendlier 400 message.
    """

    uploaded_by = _MentionAuthorMiniSerializer(read_only=True)
    deleted_by = _MentionAuthorMiniSerializer(read_only=True, allow_null=True)

    class Meta:
        model = TaskAttachment
        fields = [
            "id",
            "file",
            "file_name",
            "file_size",
            "file_mime",
            "external_url",
            "external_title",
            "is_pinned",
            "uploaded_by",
            "deleted_by",
            "created_at",
            "is_deleted",
            "deleted_at",
        ]
        read_only_fields = [
            "id",
            "file_size",
            "file_mime",
            "uploaded_by",
            "deleted_by",
            "created_at",
            "is_deleted",
            "deleted_at",
        ]

    @staticmethod
    def _checked_size(file: Any) -> int:
        """Reject an upload over the size ceiling (ADR-0075 #4)."""
        size = getattr(file, "size", None)
        if size is None or size > MAX_ATTACHMENT_SIZE_BYTES:
            raise serializers.ValidationError(
                f"File exceeds the {MAX_ATTACHMENT_SIZE_BYTES // (1024 * 1024)} MB limit.",
                code="attachment_too_large",
            )
        return int(size)

    def _checked_mime(self, file: Any) -> str:
        """Resolve the declared MIME and enforce the applicable allow-list.

        Uses the RESOLVED per-project allow-list (ADR-0153, #976) when the viewset
        injected the project into context; otherwise falls back to the system seed
        default. The security denylist (``text/html`` etc.) is always applied
        inside ``is_attachment_mime_allowed`` regardless of scope.
        """
        declared = getattr(file, "content_type", "") or ""
        mime = declared.split(";", 1)[0].strip().lower()  # strip any "; charset=..." trailer

        project = self.context.get("attachment_project")
        if project is None:
            if mime not in ALLOWED_ATTACHMENT_MIMES or mime in SYSTEM_ATTACHMENT_DENYLIST:
                raise UnsupportedAttachmentMediaType(
                    f"File type {mime!r} is not allowed. Allowed types: "
                    "PDF, JPG, PNG, WebP, XLSX, CSV, DOCX.",
                    code="attachment_unsupported_mime",
                )
            return mime

        from .attachment_policy import (
            is_attachment_mime_allowed,
            resolve_effective_attachment_types,
        )

        if not is_attachment_mime_allowed(project, mime):
            allowed = resolve_effective_attachment_types(project)
            raise UnsupportedAttachmentMediaType(
                f"File type {mime!r} is not allowed for this project."
                + (
                    f" Allowed types: {', '.join(allowed)}."
                    if allowed
                    else " No file types are currently allowed."
                ),
                code="attachment_unsupported_mime",
            )
        return mime

    def _validate_upload(self, attrs: dict[str, Any], file: Any) -> None:
        """Size, MIME allow-list, content sniff, and metadata removal for a new file."""
        size = self._checked_size(file)
        mime = self._checked_mime(file)

        # The declared MIME passed the allow-list, but the client controls it.
        # Sniff the real bytes so a payload cannot pose as an allowed type
        # (#1003). A mismatch here means the declared MIME lied about the
        # actual content — that is a media-type problem (415), not a
        # malformed-request problem (400) — ADR-0075 constraint #5 (#573).
        sniff_error = _sniff_attachment_content(file, mime)
        if sniff_error:
            raise UnsupportedAttachmentMediaType(sniff_error, code="attachment_content_mismatch")

        # Replaces the upload itself, so the recorded size describes the stored bytes.
        try:
            cleaned = clean_uploaded_image(file)
        except ImageFormatError as exc:
            raise serializers.ValidationError(
                "This image is incomplete or damaged. Export it again and upload the new copy.",
                code="attachment_image_unreadable",
            ) from exc
        if cleaned is not file:
            attrs["file"] = cleaned
            size = int(cleaned.size)

        attrs["file_size"] = size
        attrs["file_mime"] = mime
        if not attrs.get("file_name"):
            attrs["file_name"] = getattr(file, "name", "")

    @staticmethod
    def _validate_external_url(external: Any) -> None:
        """External URL must be http(s) — reject ``javascript:``, ``file://``, etc."""
        external_str = str(external)
        scheme = external_str.split(":", 1)[0].lower() if ":" in external_str else ""
        if scheme not in ("http", "https"):
            raise serializers.ValidationError(
                "Only http(s) URLs are accepted for external attachments.",
                code="attachment_unsupported_scheme",
            )

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        file = attrs.get("file") or getattr(self.instance, "file", None)
        external = attrs.get("external_url") or getattr(self.instance, "external_url", "")
        has_file = bool(file)
        has_url = bool(external)
        if has_file == has_url:
            raise serializers.ValidationError(
                "Provide either a file upload OR an external_url, not both and not neither.",
                code="attachment_file_xor_url",
            )

        if has_file and not self.instance:
            self._validate_upload(attrs, file)

        # Sanitize the stored filename regardless of source (#892). file_name is
        # writable and echoed back verbatim, so both the client-supplied value
        # and the file.name fallback above are scrubbed of HTML/control chars
        # before they reach the DB and any download Content-Disposition header.
        if attrs.get("file_name"):
            attrs["file_name"] = _sanitize_attachment_filename(str(attrs["file_name"]))

        if has_url:
            self._validate_external_url(external)

        return attrs


class SignedDownloadUrlSerializer(serializers.Serializer[Any]):
    """Response shape for the signed-URL action.

    Storage backends compose the actual URL; the serializer is for OpenAPI docs.
    """

    url = serializers.URLField(read_only=True)
    expires_at = serializers.DateTimeField(read_only=True)


class TaskCommentSerializer(serializers.ModelSerializer[TaskComment]):
    """Append-only task comment with single-level reply nesting.

    `body` is required + length-capped. `parent` must be a top-level comment
    on the same task. Edits are limited to a 15-min window after creation.
    """

    author = _MentionAuthorMiniSerializer(read_only=True)
    deleted_by = _MentionAuthorMiniSerializer(read_only=True, allow_null=True)
    acknowledged_count = serializers.SerializerMethodField()
    reaction_count = serializers.SerializerMethodField()
    has_my_acknowledgement = serializers.SerializerMethodField()
    has_my_reaction = serializers.SerializerMethodField()
    my_reaction_id = serializers.SerializerMethodField()

    class Meta:
        model = TaskComment
        fields = [
            "id",
            "task",
            "parent",
            "author",
            "body",
            "edited_at",
            "created_at",
            "is_deleted",
            "deleted_at",
            "deleted_by",
            "acknowledged_count",
            "reaction_count",
            "has_my_acknowledgement",
            "has_my_reaction",
            "my_reaction_id",
        ]
        read_only_fields = [
            "id",
            "task",
            "author",
            "edited_at",
            "created_at",
            "is_deleted",
            "deleted_at",
            "deleted_by",
            "acknowledged_count",
            "reaction_count",
            "has_my_acknowledgement",
            "has_my_reaction",
            "my_reaction_id",
        ]

    def get_acknowledged_count(self, obj: TaskComment) -> int:
        # Read the prefetch cache populated by TaskCommentViewSet.get_queryset()
        # (.prefetch_related("acknowledgements")) instead of issuing a new COUNT
        # query per comment row. len() on the prefetched cache is deliberate here;
        # .count() would defeat the prefetch with a per-row query (N+1).
        # nosemgrep: len-all-count
        return len(obj.acknowledgements.all())

    def get_reaction_count(self, obj: TaskComment) -> int:
        # Same: read the prefetch cache for "reactions" (len() deliberate — see above).
        # nosemgrep: len-all-count
        return len(obj.reactions.all())

    def get_has_my_acknowledgement(self, obj: TaskComment) -> bool:
        request = self.context.get("request")
        if request is None or not getattr(request.user, "is_authenticated", False):
            return False
        # Iterate the prefetch cache instead of issuing a per-comment
        # filter(user=…).exists() query.
        user_pk = request.user.pk
        return any(a.user_id == user_pk for a in obj.acknowledgements.all())

    def _my_reaction(self, obj: TaskComment) -> CommentReaction | None:
        """The requesting user's reaction on this comment, or None.

        Read from the ``reactions`` prefetch cache (populated by the viewset) so a
        thread of N comments issues no extra query. The 0.2 allow-list is a single
        emoji, so at most one reaction per (comment, user) — the first match wins.
        """
        request = self.context.get("request")
        if request is None or not getattr(request.user, "is_authenticated", False):
            return None
        user_pk = request.user.pk
        for r in obj.reactions.all():
            if r.user_id == user_pk:
                return r
        return None

    def get_has_my_reaction(self, obj: TaskComment) -> bool:
        # Lets the client render the reacted/pressed state and pick toggle-on vs
        # toggle-off — without it the 👍 button was a one-way write (#2171).
        return self._my_reaction(obj) is not None

    def get_my_reaction_id(self, obj: TaskComment) -> str | None:
        # The reaction row id the client DELETEs to un-react. Only ever the
        # requesting user's own reaction, so this leaks nothing about others.
        reaction = self._my_reaction(obj)
        return str(reaction.pk) if reaction is not None else None

    def validate_body(self, value: str) -> str:
        if not value or not value.strip():
            raise serializers.ValidationError("Body cannot be blank.")
        if len(value) > MAX_COMMENT_BODY_CHARS:
            raise serializers.ValidationError(
                f"Body exceeds {MAX_COMMENT_BODY_CHARS} character limit.",
                code="comment_body_too_long",
            )
        return value

    def validate_parent(self, value: TaskComment | None) -> TaskComment | None:
        """Enforce single-level reply nesting and same-task scoping."""
        if value is None:
            return value
        # The viewset has already established the task from the URL; the view
        # passes `task` into save(), so the parent must match. This runs BEFORE the
        # depth check: any parent not on THIS task (including a reply on another task)
        # must look exactly like a nonexistent one, or the depth error becomes the oracle.
        view = self.context.get("view")
        task_pk = getattr(view, "kwargs", {}).get("task_pk") if view else None
        if (task_pk and str(value.task_id) != str(task_pk)) or value.is_deleted:
            # Same message and code as the "does not exist" error DRF raises for an
            # unknown pk: a distinct error would confirm that a comment UUID exists on
            # another task (existence oracle, #4010).
            self.fields["parent"].fail("does_not_exist", pk_value=value.pk)
        if value.parent_id is not None:
            raise serializers.ValidationError(
                "Replies cannot themselves be replied to (one level only).",
                code="comment_reply_depth",
            )
        return value

    def update(self, instance: TaskComment, validated_data: dict[str, Any]) -> TaskComment:
        """Enforce edit window (ADR-0075 locked constraint #11)."""
        from datetime import timedelta

        if (timezone.now() - instance.created_at) > timedelta(seconds=COMMENT_EDIT_WINDOW_SECONDS):
            raise serializers.ValidationError(
                {"detail": "Edits are only allowed within 15 minutes of posting."},
                code="comment_edit_window_closed",
            )
        new_body = validated_data.get("body")
        if new_body is not None and new_body != instance.body:
            instance.edited_at = timezone.now()
        return super().update(instance, validated_data)


class TaskNoteSerializer(serializers.ModelSerializer[TaskNote]):
    """Per-author task note (ADR-0143, #740).

    Append-with-edit-window: `body` is required + length-capped; the author may
    edit only their own note within 15 min of creation (enforced in `update()`).
    `pinned` and `decision` are server-managed (pin via the dedicated action;
    `decision` is the read-only #748 seam) so neither is client-writable here —
    only `body` is.
    """

    author = _MentionAuthorMiniSerializer(read_only=True)
    deleted_by = _MentionAuthorMiniSerializer(read_only=True, allow_null=True)

    class Meta:
        model = TaskNote
        fields = [
            "id",
            "task",
            "author",
            "body",
            "pinned",
            "decision",
            "edited_at",
            "created_at",
            "is_deleted",
            "deleted_at",
            "deleted_by",
        ]
        read_only_fields = [
            "id",
            "task",
            "author",
            "pinned",
            "decision",
            "edited_at",
            "created_at",
            "is_deleted",
            "deleted_at",
            "deleted_by",
        ]

    def validate_body(self, value: str) -> str:
        if not value or not value.strip():
            raise serializers.ValidationError("Body cannot be blank.")
        if len(value) > MAX_NOTE_BODY_CHARS:
            raise serializers.ValidationError(
                f"Body exceeds {MAX_NOTE_BODY_CHARS} character limit.",
                code="note_body_too_long",
            )
        return value

    def update(self, instance: TaskNote, validated_data: dict[str, Any]) -> TaskNote:
        """Enforce the 15-min self-edit window (ADR-0143)."""
        from datetime import timedelta

        if (timezone.now() - instance.created_at) > timedelta(seconds=NOTE_EDIT_WINDOW_SECONDS):
            raise serializers.ValidationError(
                {"detail": "Edits are only allowed within 15 minutes of posting."},
                code="note_edit_window_closed",
            )
        new_body = validated_data.get("body")
        if new_body is not None and new_body != instance.body:
            instance.edited_at = timezone.now()
        return super().update(instance, validated_data)


@extend_schema_serializer(component_name="DecisionTaskContext")
class _DecisionTaskContextSerializer(serializers.Serializer[Any]):
    """Minimal task context for a Decisions-view row — the click-through target."""

    id = serializers.UUIDField(source="task_id", read_only=True)
    name = serializers.CharField(source="task.name", read_only=True)
    qualified_id = serializers.SerializerMethodField(
        help_text="Citable reference (``PLAT-T-10``) that ``GET /resolve/`` accepts back."
    )

    def get_qualified_id(self, obj: TaskNote) -> str:
        return format_qualified_ref(
            obj.task.project.code, format_short_id_display(obj.task.short_id, "T")
        )


@extend_schema_serializer(component_name="DecisionSprintContext")
class _DecisionSprintContextSerializer(serializers.Serializer[Any]):
    """Minimal sprint context for grouping a Decisions-view row (null = backlog)."""

    id = serializers.UUIDField(source="task.sprint_id", read_only=True, allow_null=True)
    name = serializers.CharField(source="task.sprint.name", read_only=True, allow_null=True)
    state = serializers.CharField(source="task.sprint.state", read_only=True, allow_null=True)


class DecisionNoteSerializer(serializers.ModelSerializer[TaskNote]):
    """Read-only Decisions-view row (ADR-0167, #748).

    A decision-flagged task note plus the task + sprint context the web client needs to
    group by sprint and link back to the task drawer. Read-only: the ``decision`` flag is
    toggled via ``TaskNoteViewSet.decision`` (mirroring ``pin``), never written here.
    """

    author = _MentionAuthorMiniSerializer(read_only=True)
    task = serializers.SerializerMethodField()
    sprint = serializers.SerializerMethodField()

    class Meta:
        model = TaskNote
        fields = [
            "id",
            "body",
            "decision",
            "pinned",
            "author",
            "edited_at",
            "created_at",
            "task",
            "sprint",
        ]
        read_only_fields = fields

    @extend_schema_field(_DecisionTaskContextSerializer())
    def get_task(self, obj: TaskNote) -> dict[str, Any]:
        return _DecisionTaskContextSerializer(obj).data

    @extend_schema_field(_DecisionSprintContextSerializer(allow_null=True))
    def get_sprint(self, obj: TaskNote) -> dict[str, Any] | None:
        # Backlog notes have no sprint — return null so the client buckets them into
        # the "(No sprint)" group rather than rendering an empty sprint header.
        if obj.task.sprint_id is None:
            return None
        return _DecisionSprintContextSerializer(obj).data


class CommentAcknowledgementSerializer(serializers.ModelSerializer[CommentAcknowledgement]):
    """One-shot ack chip. No user-supplied fields — the viewset sets user from request."""

    user = _MentionAuthorMiniSerializer(read_only=True)

    class Meta:
        model = CommentAcknowledgement
        fields = ["id", "user", "created_at"]
        read_only_fields = fields


class CommentReactionSerializer(serializers.ModelSerializer[CommentReaction]):
    """Single-emoji reaction. 0.2 allow-list is {'👍'} only."""

    user = _MentionAuthorMiniSerializer(read_only=True)

    class Meta:
        model = CommentReaction
        fields = ["id", "user", "emoji", "created_at"]
        read_only_fields = ["id", "user", "created_at"]

    def validate_emoji(self, value: str) -> str:
        if value not in ALLOWED_REACTION_EMOJI:
            allowed = ", ".join(repr(e) for e in sorted(ALLOWED_REACTION_EMOJI))
            raise serializers.ValidationError(
                f"Reaction {value!r} not in allow-list ({allowed}).",
                code="reaction_unsupported_emoji",
            )
        return value


# ---------------------------------------------------------------------------
# Workflow settings — Phases (root tasks) and Custom Fields (#521)
# ---------------------------------------------------------------------------


# Compiled once at import time — the Workflow page edits a small set of phase
# rows, but Boards may issue this validator on every reorder PATCH.
_PHASE_COLOR_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")


class PhaseSerializer(serializers.ModelSerializer[Task]):
    """Read/write serializer for project phases.

    A *phase* in TruePPM is a WBS L1 (root-level) task: ``wbs_path`` matches
    ``^\\d+$``. This serializer exposes the subset of Task fields that the
    Workflow settings page edits (name, color) plus read-only context
    (task count, server_version) — no schedule fields, no status, no
    dependencies. Create/delete are routed through the viewset which also
    assigns ``wbs_path`` and short_id (create) or soft-deletes the row and
    its WBS subtree (delete).
    """

    task_count = serializers.SerializerMethodField()
    qualified_id = serializers.SerializerMethodField(
        help_text="The task's citable reference (``PLAT-T-10``)."
    )

    class Meta:
        model = Task
        fields = [
            "id",
            "qualified_id",
            "name",
            "color",
            "priority_rank",
            "wbs_path",
            "task_count",
            "server_version",
        ]
        read_only_fields = ["id", "priority_rank", "wbs_path", "task_count", "server_version"]

    def get_qualified_id(self, obj: Task) -> str:
        return format_qualified_task_ref(obj)

    def get_task_count(self, obj: Task) -> int:
        """Number of non-deleted tasks in this phase, including the phase itself."""
        # ``descendants_count`` is annotated on the queryset by ``PhaseViewSet``.
        return int(getattr(obj, "descendants_count", 0))

    def validate_name(self, value: str) -> str:
        value = value.strip()
        if not value:
            raise serializers.ValidationError("name must be a non-empty string.")
        if len(value) > 255:
            raise serializers.ValidationError("name must be ≤ 255 characters.")
        return value

    def validate_color(self, value: str | None) -> str | None:
        if not value:
            return None
        if not _PHASE_COLOR_RE.fullmatch(value):
            raise serializers.ValidationError("color must be a #RRGGBB hex string or null.")
        return value


def _validate_custom_field_option(entry: Any, seen_values: set[str]) -> dict[str, Any]:
    """Validate one select-field option and return it normalized.

    ``seen_values`` is mutated with each accepted value so duplicate detection
    keeps its original position in the guard order — which error a malformed
    option reports first is part of the API contract and must not be reordered.
    """
    if not isinstance(entry, dict):
        raise serializers.ValidationError("each option must be an object.")
    opt_value = entry.get("value")
    opt_label = entry.get("label", opt_value)
    opt_color = entry.get("color")
    if not isinstance(opt_value, str) or not opt_value.strip():
        raise serializers.ValidationError("each option must have a non-empty value.")
    if len(opt_value) > 32:
        raise serializers.ValidationError("option value must be ≤ 32 characters.")
    if opt_value in seen_values:
        raise serializers.ValidationError(f"duplicate option value: {opt_value!r}")
    seen_values.add(opt_value)
    if not isinstance(opt_label, str) or len(opt_label) > 64:
        raise serializers.ValidationError("option label must be a string ≤ 64 chars.")
    if opt_color is not None and not (
        isinstance(opt_color, str) and _PHASE_COLOR_RE.fullmatch(opt_color)
    ):
        raise serializers.ValidationError("option color must be a #RRGGBB hex string or null.")
    return {"value": opt_value, "label": opt_label, "color": opt_color}


class ProjectCustomFieldSerializer(serializers.ModelSerializer[ProjectCustomField]):
    """Read/write serializer for project custom field definitions (#521).

    Enforces:
    - per-project case-insensitive name uniqueness (DB-level constraint + a
      friendlier error here on create);
    - ``options`` non-empty list of unique ``{value, label}`` rows for
      SINGLE_SELECT / MULTI_SELECT, empty for every other type;
    - ``PROJECT_CUSTOM_FIELD_MAX`` cap per project (32) on create.

    Field type is immutable after create — switching a select field to text
    would orphan the option list semantically. Recreate the field instead.
    """

    class Meta:
        model = ProjectCustomField
        fields = [
            "id",
            "name",
            "field_type",
            "required",
            "options",
            "order",
            "show_on_card",
            "server_version",
            "created_at",
            "updated_at",
        ]
        read_only_fields = ["id", "server_version", "created_at", "updated_at"]

    def validate_name(self, value: str) -> str:
        value = value.strip()
        if not value:
            raise serializers.ValidationError("name must be a non-empty string.")
        if len(value) > 64:
            raise serializers.ValidationError("name must be ≤ 64 characters.")
        return value

    def validate_options(self, value: Any) -> list[dict[str, Any]]:
        if not isinstance(value, list):
            raise serializers.ValidationError("options must be a list.")
        seen_values: set[str] = set()
        if len(value) > 50:
            raise serializers.ValidationError("options must contain at most 50 entries.")
        return [_validate_custom_field_option(entry, seen_values) for entry in value]

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # field_type is immutable after create — the model's PATCH path filters
        # it out, but reject it explicitly here so the API returns a 400 with a
        # clear message instead of silently ignoring the request.
        if self.instance is not None and "field_type" in self.initial_data:
            requested = self.initial_data["field_type"]
            if requested != self.instance.field_type:
                raise serializers.ValidationError(
                    {"field_type": "field_type is immutable after create."}
                )
        field_type = attrs.get(
            "field_type",
            getattr(self.instance, "field_type", None),
        )
        options = attrs.get("options", getattr(self.instance, "options", []))
        select_types = {CustomFieldType.SINGLE_SELECT, CustomFieldType.MULTI_SELECT}
        if field_type in select_types:
            if not options:
                raise serializers.ValidationError(
                    {"options": "options must be a non-empty list for select types."}
                )
        else:
            if options:
                raise serializers.ValidationError(
                    {"options": "options must be empty for non-select field types."}
                )
        return attrs

    def create(self, validated_data: dict[str, Any]) -> ProjectCustomField:
        project = validated_data["project"]
        existing = ProjectCustomField.objects.filter(project=project).count()
        if existing >= PROJECT_CUSTOM_FIELD_MAX:
            raise serializers.ValidationError(
                {
                    "detail": (
                        f"Project already has {PROJECT_CUSTOM_FIELD_MAX} custom fields "
                        "(the per-project cap). Delete or rename one before adding another."
                    )
                }
            )
        # Case-insensitive name uniqueness — surface a friendly error here instead
        # of leaning on the DB UniqueConstraint failure (less helpful message).
        name_ci = validated_data["name"].casefold()
        if any(
            f.name.casefold() == name_ci for f in ProjectCustomField.objects.filter(project=project)
        ):
            raise serializers.ValidationError(
                {"name": f"A custom field named {validated_data['name']!r} already exists."}
            )
        # Append by default — the client may reorder afterwards via PATCH.
        if validated_data.get("order", 0) == 0:
            from django.db.models import Max as _Max

            current_max = (
                ProjectCustomField.objects.filter(project=project).aggregate(m=_Max("order"))["m"]
                or 0
            )
            validated_data["order"] = current_max + 1
        return super().create(validated_data)

    def update(
        self, instance: ProjectCustomField, validated_data: dict[str, Any]
    ) -> ProjectCustomField:
        # Same case-insensitive uniqueness check as create, excluding this row so
        # renaming to its own current name (or recasing it) still succeeds (#5316).
        if "name" in validated_data and (
            ProjectCustomField.objects.filter(
                project_id=instance.project_id, name__iexact=validated_data["name"]
            )
            .exclude(pk=instance.pk)
            .exists()
        ):
            raise serializers.ValidationError(
                {"name": f"A custom field named {validated_data['name']!r} already exists."}
            )
        # Bump server_version on every write so optimistic-lock-aware clients
        # (the Workflow drag-to-reorder hook) can detect concurrent edits.
        instance.server_version = (instance.server_version or 0) + 1
        # The pre-check above is check-then-act: a concurrent rename can still hit
        # unique_custom_field_name_per_project_ci, so map that to the same 400. The
        # savepoint keeps the request transaction usable after the IntegrityError.
        from django.db import IntegrityError, transaction

        try:
            with transaction.atomic():
                return super().update(instance, validated_data)
        except IntegrityError as exc:
            raise serializers.ValidationError(
                {"name": f"A custom field named {validated_data.get('name')!r} already exists."}
            ) from exc


# ---------------------------------------------------------------------------
# Project analytics/rollup reads — response schemas (#3679, #3652 sub-issue A)
#
# These document GET endpoints on ProjectOverviewView / ProjectAttentionView /
# ProjectMyTasksView / ProjectSprintHealthView / ProjectVelocityView /
# ProjectBurnView / ProjectViewSet that previously declared a free-form
# {"type": "object"} 2xx body (drf-spectacular OpenApiTypes.OBJECT with no
# properties). Fields are read directly off the backing view/service function
# that builds the response dict — see each serializer's docstring for the
# source of truth; none was invented. None of these views is changed to call
# `.data` on these serializers — like the sibling `ProjectForecastSerializer` /
# `FlowMetricsSerializer` usage earlier in this file, they exist purely for
# `@extend_schema` declaration, and the view keeps returning its own dict.
# ---------------------------------------------------------------------------


class ProjectOverviewNextMilestoneSerializer(serializers.Serializer[dict[str, Any]]):
    """The ``next_milestone`` block of ``GET /projects/{id}/overview/`` (#3679)."""

    id = serializers.CharField(read_only=True)
    qualified_id = serializers.CharField(
        read_only=True, help_text="The milestone's citable reference (``PLAT-T-10``)."
    )
    name = serializers.CharField(read_only=True)
    date = serializers.DateField(read_only=True, allow_null=True)
    percent_complete = serializers.IntegerField(read_only=True, allow_null=True)
    baseline_date = serializers.DateField(
        read_only=True,
        allow_null=True,
        help_text=METRIC_DEFINITIONS["next_milestone_baseline_date"],
    )
    total_float = serializers.IntegerField(
        read_only=True,
        allow_null=True,
        help_text=METRIC_DEFINITIONS["next_milestone_total_float"],
    )
    forecast = MilestoneForecastSerializer(read_only=True)


class ProjectOverviewWindowSerializer(serializers.Serializer[dict[str, str]]):
    """The inclusive date range the Overview's over-allocation figure covers (#5103)."""

    start = serializers.DateField(read_only=True)
    end = serializers.DateField(read_only=True)


class ProjectOverviewSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/projects/{id}/overview/`` (``ProjectOverviewView.get``, #3679).

    ``risk_premium_*`` fields come from
    :func:`trueppm_api.apps.scheduling.risk_premium.build_risk_premium`; the
    ``forecast_staleness``/``plan_version``/``plan_version_current`` fields come
    from
    :func:`trueppm_api.apps.scheduling.forecast_staleness.forecast_staleness_from_run`.
    Exactly one of ``team_utilization_pct``/``team_utilization_reason`` is set — see
    :func:`trueppm_api.apps.projects.utilization.compute_team_utilization`.
    """

    schedule_health = serializers.ChoiceField(
        choices=["on_track", "at_risk", "critical", "unknown"], read_only=True
    )
    spi = serializers.FloatField(read_only=True, allow_null=True)
    risk_premium_days = serializers.IntegerField(
        read_only=True,
        allow_null=True,
        help_text=(
            "P80 minus the CPM finish, in signed calendar days measured in working "
            "time (#4204): a start-of-day milestone finish on a Monday equals the end "
            "of the Friday before it."
        ),
    )
    risk_premium_ratio = serializers.FloatField(read_only=True, allow_null=True)
    risk_premium_band = serializers.CharField(read_only=True, allow_null=True)
    risk_premium_as_of = serializers.CharField(read_only=True, allow_null=True)
    risk_premium_reason = serializers.CharField(read_only=True, allow_null=True)
    risk_premium_state = serializers.ChoiceField(
        choices=["not_run", "unmeasurable", "stale", "zero", "premium", "negative"],
        read_only=True,
    )
    risk_premium_cpm_finish = serializers.CharField(read_only=True, allow_null=True)
    risk_premium_p80 = serializers.CharField(read_only=True, allow_null=True)
    forecast_staleness = serializers.ChoiceField(
        choices=["current", "project_changed", "aged", "unknown", "engine_superseded"],
        read_only=True,
    )
    plan_version = serializers.IntegerField(read_only=True, allow_null=True)
    plan_version_current = serializers.IntegerField(read_only=True, allow_null=True)
    tasks_late_count = serializers.IntegerField(read_only=True)
    critical_task_count = serializers.IntegerField(
        read_only=True,
        help_text=(
            "Leaf rows only. A phase's is_critical is a rollup of its children "
            "(ADR-0293), not a fact about the phase row itself, so counting it "
            "would double-count the child whose criticality produced it."
        ),
    )
    total_tasks = serializers.IntegerField(
        read_only=True,
        help_text=(
            "Leaf rows only — phase rows are excluded, same as critical_task_count "
            "and complete_tasks."
        ),
    )
    complete_tasks = serializers.IntegerField(
        read_only=True,
        help_text=(
            "Leaf rows only. A phase's status is a rollup of its children "
            "(ADR-0293) and is never set directly, so counting it would double-"
            "count the children whose completion rolled it up."
        ),
    )
    tasks_with_duration_count = serializers.IntegerField(
        read_only=True, help_text=METRIC_DEFINITIONS["tasks_with_duration_count"]
    )
    seed_unowned_task_count = serializers.IntegerField(
        read_only=True,
        help_text="Untouched template-seeded leaf tasks with no resource assignment.",
    )
    seed_unconfirmed_milestone_count = serializers.IntegerField(
        read_only=True, help_text="Template-seeded milestones nobody has edited."
    )
    next_milestone = ProjectOverviewNextMilestoneSerializer(read_only=True, allow_null=True)
    team_utilization_pct = serializers.FloatField(read_only=True, allow_null=True)
    team_utilization_reason = serializers.ChoiceField(
        choices=["no_roster", "no_capacity"], read_only=True, allow_null=True
    )
    over_allocated_count = serializers.IntegerField(
        read_only=True, allow_null=True, help_text=METRIC_DEFINITIONS["over_allocated_count"]
    )
    over_allocated_reason = serializers.ChoiceField(
        choices=["withheld"],
        read_only=True,
        allow_null=True,
        help_text=(
            "Why over_allocated_count is null (rule 119): withheld when the caller is "
            "below Scheduler, the team's capacity-signal policy excludes them, or an "
            "agent token's scope excludes Resources."
        ),
    )
    over_allocated_window = ProjectOverviewWindowSerializer(read_only=True, allow_null=True)
    changes_since = serializers.DateTimeField(
        read_only=True, help_text=METRIC_DEFINITIONS["changes_since"]
    )
    owner_name = serializers.CharField(read_only=True, allow_null=True)
    open_risk_count = serializers.IntegerField(read_only=True)
    high_risk_count = serializers.IntegerField(read_only=True)
    start_date = serializers.DateField(read_only=True)
    as_of = serializers.DateTimeField(
        read_only=True,
        help_text=(
            "When the server computed this payload (ADR-1314). Every figure here is "
            "read live at that moment."
        ),
    )
    definitions = definitions_field("ProjectOverviewDefinitions", OVERVIEW_DEFINED)


class ProjectAttentionItemSerializer(serializers.Serializer[dict[str, Any]]):
    """One row of ``GET /api/v1/projects/{id}/attention/`` (``ProjectAttentionView.get``, #3679)."""

    severity = serializers.ChoiceField(choices=["critical", "warning", "info"], read_only=True)
    type = serializers.ChoiceField(
        choices=[
            "critical_task_late",
            "unassigned_approaching",
            "baseline_drift",
            "overallocation",
        ],
        read_only=True,
    )
    task_id = serializers.CharField(read_only=True, allow_null=True)
    task_name = serializers.CharField(read_only=True, allow_null=True)
    assignee_name = serializers.CharField(read_only=True, allow_null=True)
    date = serializers.CharField(read_only=True, allow_null=True)
    detail = serializers.CharField(read_only=True, allow_null=True)
    link_target = serializers.CharField(read_only=True, allow_null=True)
    peak_units = DecimalStringField(
        read_only=True,
        allow_null=True,
        help_text=(
            "On an `overallocation` item, the resource's highest single-day load as a "
            "fraction of full time. Null on every other type."
        ),
    )
    peak_date = serializers.DateField(
        read_only=True,
        allow_null=True,
        help_text=(
            "The day `peak_units` falls on. Null on every other type, and when the load "
            "comes only from tasks with no schedule dates."
        ),
    )
    max_units = DecimalStringField(
        read_only=True,
        allow_null=True,
        help_text=(
            "On an `overallocation` item, the capacity on this project that `peak_units` "
            "exceeds. Null on every other type."
        ),
    )
    max_units_source = max_units_source_field("Null on every other type.", allow_null=True)


class ProjectAttentionSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/projects/{id}/attention/`` (#3679)."""

    items = ProjectAttentionItemSerializer(many=True, read_only=True)


class ProjectMyTasksTaskSerializer(serializers.Serializer[dict[str, Any]]):
    """One row of ``GET /api/v1/projects/{id}/my-tasks/`` (``ProjectMyTasksView.get``, #3679)."""

    id = serializers.CharField(read_only=True)
    name = serializers.CharField(read_only=True)
    due = serializers.DateField(read_only=True, allow_null=True)
    status = serializers.CharField(read_only=True)
    percent_complete = serializers.IntegerField(read_only=True, allow_null=True)
    is_critical = serializers.BooleanField(read_only=True)
    owner_name = serializers.CharField(read_only=True)
    owner_initials = serializers.CharField(read_only=True)


class ProjectMyTasksSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/projects/{id}/my-tasks/`` (#3679)."""

    tasks = ProjectMyTasksTaskSerializer(many=True, read_only=True)


class ProjectSprintHealthSignalSerializer(serializers.Serializer[dict[str, Any]]):
    """One tripped Tier-3 signal in :func:`services.sprint_health` (ADR-0101 §4, #3679)."""

    key = serializers.ChoiceField(
        choices=["orphan", "phase_span", "summary_in_sprint", "outside_sprint_window"],
        read_only=True,
    )
    count = serializers.IntegerField(read_only=True)
    tone = serializers.ChoiceField(choices=["info", "warn"], read_only=True)
    detail = serializers.CharField(read_only=True)


class ProjectSprintHealthSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/projects/{id}/sprint-health/`` (#988, #3679)."""

    signals = ProjectSprintHealthSignalSerializer(many=True, read_only=True)


class ProjectBurnSeriesPointSerializer(serializers.Serializer[dict[str, Any]]):
    """One day of a burndown/burnup curve (:func:`services._daily_burn_series`, #3679)."""

    date = serializers.DateField(read_only=True)
    actual = serializers.IntegerField(read_only=True)
    scope = serializers.IntegerField(read_only=True)
    ideal = serializers.FloatField(read_only=True)


class ProjectBurnCombinedPointSerializer(serializers.Serializer[dict[str, Any]]):
    """One day of the combined burn curve (:func:`services.burn_series_combined`, #3679)."""

    date = serializers.DateField(read_only=True)
    remaining = serializers.IntegerField(read_only=True)
    completed = serializers.IntegerField(read_only=True)
    total = serializers.IntegerField(read_only=True)
    ideal = serializers.FloatField(read_only=True)


class ProjectBurnSeriesSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``?chart_type=burndown|burnup`` on ``GET /projects/{id}/burn/``.

    See :func:`services.burn_series` (#3679). The ``baseline_series`` overlay
    was removed in #3246: it had no consumer.
    """

    chart_type = serializers.ChoiceField(choices=["burndown", "burnup"], read_only=True)
    metric = serializers.ChoiceField(choices=["tasks", "points"], read_only=True)
    since = serializers.DateField(read_only=True)
    until = serializers.DateField(read_only=True)
    clamped = serializers.BooleanField(
        read_only=True,
        help_text=(
            "True when a defaulted since was shortened to the maximum window and older "
            "history was dropped. False for an explicit since and for a project whose "
            "history is exactly the maximum window long."
        ),
    )
    series = ProjectBurnSeriesPointSerializer(many=True, read_only=True)
    as_of = serializers.DateTimeField(
        read_only=True,
        help_text=(
            "When the server computed this payload (ADR-1314). Every figure here is "
            "read live at that moment."
        ),
    )
    definitions = definitions_field("ProjectBurnSeriesDefinitions", BURN_DEFINED)


class ProjectBurnCombinedSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``?chart_type=combined`` on ``GET /projects/{id}/burn/``.

    See :func:`services.burn_series_combined` (#3679).
    """

    chart_type = serializers.ChoiceField(choices=["combined"], read_only=True)
    metric = serializers.ChoiceField(choices=["tasks", "points"], read_only=True)
    since = serializers.DateField(read_only=True)
    until = serializers.DateField(read_only=True)
    clamped = serializers.BooleanField(
        read_only=True,
        help_text=(
            "True when a defaulted since was shortened to the maximum window and older "
            "history was dropped. False for an explicit since and for a project whose "
            "history is exactly the maximum window long."
        ),
    )
    series = ProjectBurnCombinedPointSerializer(many=True, read_only=True)
    as_of = serializers.DateTimeField(
        read_only=True,
        help_text=(
            "When the server computed this payload (ADR-1314). Every figure here is "
            "read live at that moment."
        ),
    )
    definitions = definitions_field("ProjectBurnCombinedDefinitions", BURN_COMBINED_DEFINED)


class ProjectBlockedRollupSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/projects/{id}/blocked/`` (ADR-0124, #1134/#1157, #3679).

    Project-scoped counterpart to :class:`SprintBlockedRollupSerializer` — same
    :func:`blocker_services._blocked_row` builder, keyed by ``project_id``
    instead of ``sprint_id``.
    """

    project_id = serializers.UUIDField(read_only=True)
    count = serializers.IntegerField(
        read_only=True,
        help_text=(
            "The number of rows in this list, which stops at the list's row cap (see "
            "`truncated`). It is not the blocked-task metric: the full count is "
            "`blocked_count` on GET /projects/{id}/status-summary/ (ADR-1314)."
        ),
    )
    blocked = BlockedTaskRowSerializer(many=True, read_only=True)
    truncated = serializers.BooleanField(read_only=True)


@extend_schema_serializer(deprecate_fields=["load_band"])
class ProjectUtilizationDaySerializer(serializers.Serializer[dict[str, Any]]):
    """One day of one resource's load in :func:`utilization.compute_utilization` (#3679).

    ``load_health`` is the day's band in the API's one health vocabulary. A day's load
    always has a band, so it never reads ``not_computable``: the literal list below must
    match the ``ThreeLevelBandEnum`` pin in ``settings.base`` so the schema resolves it to
    that component, not to ``HealthBandEnum``. ``load_band`` is the 0.4 hyphenated
    spelling of the same verdict, kept for one minor release under
    ``api/stability.md``'s deprecation window rather than renamed in place (#4478).
    """

    hours = serializers.FloatField(read_only=True)
    capacity_hours = serializers.FloatField(
        read_only=True,
        help_text=(
            "The denominator of `load_pct`: the row's `hours_per_day` x the capacity in "
            "effect that day. That capacity is the row's `max_units` except on a day "
            "outside a dated availability baseline, where it is higher. "
            "0 means no capacity on this project; `load_pct` then reads 0 because the "
            "ratio is undefined, not because the person is idle."
        ),
    )
    tasks = serializers.ListField(child=serializers.CharField(), read_only=True)
    task_qualified_ids = serializers.ListField(
        child=serializers.CharField(),
        read_only=True,
        help_text="The tasks' citable references (``PLAT-T-10``), in ``tasks`` order.",
    )
    load_pct = serializers.FloatField(
        read_only=True,
        help_text=(
            "`hours` / `capacity_hours` x 100, to one decimal place. 0 when "
            "`capacity_hours` is 0; read `overallocated` for the verdict."
        ),
    )
    load_health = serializers.ChoiceField(
        choices=["on_track", "at_risk", "critical"],
        read_only=True,
        help_text=(
            "The day's load verdict: `critical` when `overallocated`, `at_risk` from 85% to "
            "100% load, `on_track` below 85%."
        ),
    )
    load_band = serializers.ChoiceField(
        choices=["on-track", "at-risk", "critical"],
        read_only=True,
        help_text=(
            "Deprecated hyphenated spelling of `load_health` (#4478); the same verdict. "
            "Removed no earlier than 0.6."
        ),
    )
    overallocated = serializers.BooleanField(
        read_only=True,
        help_text="Over 100% load, or any hours assigned on a day with no capacity.",
    )
    includes_estimate = serializers.BooleanField(
        read_only=True,
        help_text=(
            "The day's hours include a full-time estimate for an open task this "
            "resource's person is the assignee of with no resource assignment of theirs."
        ),
    )


class ProjectUtilizationResourceSerializer(serializers.Serializer[dict[str, Any]]):
    """One resource row in :func:`utilization.compute_utilization` (#3679)."""

    resource_id = serializers.CharField(read_only=True)
    resource_name = serializers.CharField(read_only=True)
    resource_kind = serializers.ChoiceField(choices=ResourceKind.choices, read_only=True)
    max_units = DecimalStringField(read_only=True)
    max_units_source = max_units_source_field()
    hours_per_day = serializers.FloatField(read_only=True)
    calendar_id = serializers.CharField(read_only=True, allow_null=True)
    calendar_differs_from_project = serializers.BooleanField(read_only=True)
    overallocated = serializers.BooleanField(read_only=True)
    includes_estimate = serializers.BooleanField(
        read_only=True, help_text="Any day in `days` has `includes_estimate`."
    )
    days = serializers.DictField(child=ProjectUtilizationDaySerializer(), read_only=True)


class ProjectUtilizationWindowSerializer(serializers.Serializer[dict[str, Any]]):
    """The ``window`` block of :func:`utilization.compute_utilization` (#3679)."""

    start = serializers.DateField(read_only=True)
    end = serializers.DateField(read_only=True)


class ProjectUtilizationSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/projects/{id}/utilization/`` (#3679).

    See :func:`utilization.compute_utilization`.
    """

    project_id = serializers.CharField(read_only=True)
    window = ProjectUtilizationWindowSerializer(read_only=True)
    resources = ProjectUtilizationResourceSerializer(many=True, read_only=True)
    unassigned_task_count = serializers.IntegerField(read_only=True)
    estimated_task_count = serializers.IntegerField(
        read_only=True,
        help_text=(
            "Open tasks in the window that load their assignee as a full-time estimate: "
            "the assignee holds no resource assignment on the task, and the estimate "
            "lands on the first live resource linked to their user account."
        ),
    )
    unlinked_assignee_task_count = serializers.IntegerField(
        read_only=True,
        help_text=(
            "Open tasks in the window whose assignee holds no resource assignment on "
            "them and has no live resource linked to their user account, so they add "
            "no load anywhere. Link a resource to the person, or assign one with units."
        ),
    )
    as_of = serializers.DateTimeField(
        read_only=True,
        help_text=(
            "When the server computed this payload (ADR-1314). Every figure here is "
            "read live at that moment."
        ),
    )
    definitions = definitions_field("ProjectUtilizationDefinitions", UTILIZATION_DEFINED)


class ProjectResourceAllocationTaskSerializer(serializers.Serializer[dict[str, Any]]):
    """One task span row in ``ProjectViewSet.resource_allocation`` (#3679)."""

    assignment_id = serializers.CharField(read_only=True)
    id = serializers.CharField(read_only=True)
    name = serializers.CharField(read_only=True)
    qualified_id = serializers.CharField(
        required=False, help_text="Project-qualified task reference, such as PLAT-T-10."
    )
    early_start = serializers.DateField(read_only=True, allow_null=True)
    early_finish = serializers.DateField(read_only=True, allow_null=True)
    scheduled_start = serializers.DateField(read_only=True, allow_null=True)
    units = DecimalStringField(read_only=True)
    status = serializers.CharField(read_only=True)


class ProjectResourceAllocationResourceSerializer(serializers.Serializer[dict[str, Any]]):
    """One resource row in ``ProjectViewSet.resource_allocation`` (#3679)."""

    id = serializers.CharField(read_only=True)
    name = serializers.CharField(read_only=True)
    resource_kind = serializers.ChoiceField(choices=ResourceKind.choices, read_only=True)
    max_units = DecimalStringField(read_only=True)
    max_units_source = max_units_source_field()
    capacity_periods = capacity_periods_field()
    tasks = ProjectResourceAllocationTaskSerializer(many=True, read_only=True)


class ProjectResourceAllocationSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/projects/{id}/resource-allocation/`` (issue #85, #3679)."""

    project_id = serializers.CharField(read_only=True)
    window_start = serializers.DateField(read_only=True)
    window_end = serializers.DateField(read_only=True)
    resources = ProjectResourceAllocationResourceSerializer(many=True, read_only=True)
    resource_count = serializers.IntegerField(read_only=True)
    truncated = serializers.BooleanField(read_only=True)


class ProjectResourceHeatmapResourceSerializer(serializers.Serializer[dict[str, Any]]):
    """One resource row in :func:`utilization.aggregate_utilization_weekly` (#3679)."""

    id = serializers.CharField(read_only=True)
    name = serializers.CharField(read_only=True)
    initials = serializers.CharField(read_only=True)
    resource_kind = serializers.ChoiceField(choices=ResourceKind.choices, read_only=True)
    job_role = serializers.CharField(read_only=True, allow_null=True)
    color = serializers.CharField(read_only=True)
    calendar_differs_from_project = serializers.BooleanField(read_only=True)
    max_units = DecimalStringField(read_only=True)
    max_units_source = max_units_source_field()
    util = serializers.ListField(
        child=serializers.IntegerField(),
        read_only=True,
        help_text="Whole percent per week: `util_hours` / `util_capacity_hours` x 100.",
    )
    util_hours = serializers.ListField(
        child=serializers.FloatField(),
        read_only=True,
        help_text="Assigned task hours, per week. Bookings are not counted.",
    )
    util_capacity_hours = serializers.ListField(
        child=serializers.FloatField(),
        read_only=True,
        help_text=(
            "Capacity hours per week: hours per day x the capacity in effect, summed over "
            "the week's working days. That capacity is `max_units` except in a week outside "
            "a dated availability baseline, where it is higher. A week at 0 has no capacity, "
            "and its `util` reads 0 for that reason."
        ),
    )
    util_overallocated = serializers.ListField(
        child=serializers.BooleanField(),
        read_only=True,
        help_text=(
            "One per entry of `util`: over 100%, or any hours assigned in a week "
            "with no capacity, whose `util` reads 0."
        ),
    )
    util_includes_estimate = serializers.ListField(
        child=serializers.BooleanField(),
        read_only=True,
        help_text=(
            "One per entry of `util`: whether that week's percent includes a full-time "
            "estimate for an open task with an assignee and no resource assignment of theirs."
        ),
    )


class ProjectResourceHeatmapSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/projects/{id}/resources/heatmap/`` (issue #217, ADR-0042, #3679).

    ``group_by`` echoes the grouping actually applied — ``role`` or ``none``; a
    requested ``project`` is served as ``none`` (see
    :func:`utilization.aggregate_utilization_weekly`).
    """

    weeks = serializers.ListField(child=serializers.CharField(), read_only=True)
    resources = ProjectResourceHeatmapResourceSerializer(many=True, read_only=True)
    group_by = serializers.ChoiceField(choices=["role", "none"], read_only=True)


class ProjectResourcesSummarySerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/projects/{id}/resources/summary/`` (issue #219, ADR-0042).

    See ``ProjectViewSet.resources_summary`` (#3679).
    """

    avg_utilization_pct = serializers.IntegerField(read_only=True)
    # Deliberately not the Overview's over_allocated_count (#5206, ADR-1314 amendment
    # of 2026-12-06): this one summarizes the per-project heat map beside it, so it
    # must count against the same roster slot and project calendar (#3574).
    over_allocated_count = serializers.IntegerField(
        read_only=True,
        help_text=(
            "Resources (people, and any AI agent, machine or crew) whose load on this "
            "project is over 100% in at least one week of the "
            "8 weeks from this Monday, as the resource heat map computes it: assigned "
            "task hours divided by hours per day times the project roster's units override "
            "(default units when none) times the working days of the person's calendar "
            "(the project calendar when they have none). A lower workspace availability "
            "baseline replaces those units on the days it covers, and a week with hours "
            "assigned and no capacity counts as over. A task with only an assignee "
            "counts as a full-time estimate. Bookings made on the Team tab are not "
            "counted. It can differ from the project Overview's "
            "over_allocated_count, which counts those bookings, divides by default units "
            "on each person's own calendar (Monday to Friday when none) and reads 0 rather "
            "than 409 when no schedule has been computed."
        ),
    )
    over_allocated_weeks = serializers.CharField(read_only=True)
    under_utilized_count = serializers.IntegerField(read_only=True)
    under_utilized_names = serializers.ListField(child=serializers.CharField(), read_only=True)
    headcount = serializers.IntegerField(
        read_only=True, help_text="People on the roster. AI agents, machines and crews are not."
    )
    contractor_count = serializers.IntegerField(read_only=True)


class ProjectRetroCarryoverItemSerializer(serializers.Serializer[dict[str, Any]]):
    """One unresolved retro action item in ``ProjectViewSet.retro_carryover`` (#3679).

    ADR-0071 §4b.
    """

    action_item_id = serializers.UUIDField(read_only=True)
    text = serializers.CharField(read_only=True)
    from_retro_id = serializers.UUIDField(read_only=True)
    from_sprint_id = serializers.UUIDField(read_only=True)
    from_sprint_short_id = serializers.CharField(read_only=True)
    from_sprint_qualified_id = serializers.CharField(
        read_only=True, help_text="The source sprint's citable reference (``PLAT-SP-4``)."
    )
    promoted_task_id = serializers.UUIDField(read_only=True, allow_null=True)
    promoted_task_status = serializers.CharField(read_only=True, allow_null=True)
    promoted_task_short_id = serializers.CharField(read_only=True, allow_null=True)
    promoted_task_qualified_id = serializers.CharField(
        read_only=True,
        allow_null=True,
        help_text="The promoted task's citable reference (``PLAT-T-10``); null if unpromoted.",
    )
    age_days = serializers.IntegerField(read_only=True)
    assignee_id = serializers.IntegerField(read_only=True, allow_null=True)
    assignee_username = serializers.CharField(read_only=True, allow_null=True)
    story_points = serializers.IntegerField(read_only=True, allow_null=True)


class ProjectRetroCarryoverSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/projects/{id}/retrospective/carryover/`` (ADR-0071 §4b, #3679)."""

    items = ProjectRetroCarryoverItemSerializer(many=True, read_only=True)


class ProjectIntegrationsWebhookDeliverySerializer(serializers.Serializer[dict[str, Any]]):
    """The ``last_delivery`` block of one webhook row in ``_summarize_webhooks`` (#3679)."""

    status = serializers.CharField(read_only=True)
    created_at = serializers.DateTimeField(read_only=True)
    response_status = serializers.IntegerField(read_only=True, allow_null=True)
    attempt_count = serializers.IntegerField(read_only=True)


class ProjectIntegrationsWebhookSerializer(serializers.Serializer[dict[str, Any]]):
    """One webhook row in ``_summarize_webhooks`` (ADR-0019, #3679)."""

    id = serializers.CharField(read_only=True)
    url = serializers.CharField(read_only=True)
    is_active = serializers.BooleanField(read_only=True)
    events = serializers.ListField(child=serializers.CharField(), read_only=True)
    created_at = serializers.DateTimeField(read_only=True)
    last_delivery = ProjectIntegrationsWebhookDeliverySerializer(read_only=True, allow_null=True)
    recent_failure_count = serializers.IntegerField(read_only=True)


class ProjectIntegrationsWebhooksSectionSerializer(serializers.Serializer[dict[str, Any]]):
    """The ``webhooks`` section of ``ProjectViewSet.integrations_summary`` (#3679)."""

    items = ProjectIntegrationsWebhookSerializer(many=True, read_only=True)
    total = serializers.IntegerField(read_only=True)
    active_total = serializers.IntegerField(read_only=True)
    last_delivery_at = serializers.DateTimeField(read_only=True, allow_null=True)


class ProjectIntegrationsApiTokenSerializer(serializers.Serializer[dict[str, Any]]):
    """One API token row in ``_summarize_api_tokens`` (ADR-0068, #3679)."""

    id = serializers.CharField(read_only=True)
    name = serializers.CharField(read_only=True)
    token_prefix = serializers.CharField(read_only=True)
    created_at = serializers.DateTimeField(read_only=True)
    last_used_at = serializers.DateTimeField(read_only=True, allow_null=True)


class ProjectIntegrationsApiTokensSectionSerializer(serializers.Serializer[dict[str, Any]]):
    """The ``api_tokens`` section of ``ProjectViewSet.integrations_summary`` (#3679)."""

    items = ProjectIntegrationsApiTokenSerializer(many=True, read_only=True)
    active_total = serializers.IntegerField(read_only=True)
    last_used_at = serializers.DateTimeField(read_only=True, allow_null=True)


class ProjectIntegrationsSummarySerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /api/v1/projects/{id}/integrations-summary/`` (ADR-0076, #3679).

    A 503 (one subservice failed) is documented separately on the view as
    ``{"failed": "webhooks" | "api_tokens"}`` — this serializer covers the 200 only.
    """

    webhooks = ProjectIntegrationsWebhooksSectionSerializer(read_only=True)
    api_tokens = ProjectIntegrationsApiTokensSectionSerializer(read_only=True)


#: Stored ``Task`` columns the Schedule's first paint reads (#3382). Every one is a
#: plain column — no annotation, subquery or join — so the projection costs one
#: indexed scan of the project's rows. The field names and their wire types are the
#: ones ``TaskSerializer`` already emits, so a row from this projection and a row from
#: the full list agree on every key they share.
TASK_SCHEDULE_ROW_COLUMNS: tuple[str, ...] = (
    "id",
    "short_id",
    "name",
    "wbs_path",
    "status",
    "board_lane",
    "structure_role",
    "own_status",
    "own_estimate",
    "auto_container",
    "is_milestone",
    "milestone_at_day_end",
    "is_subtask",
    "duration",
    "duration_is_placeholder",
    "percent_complete",
    "planned_start",
    "deadline",
    "early_start",
    "early_finish",
    "scheduled_start",
    "late_finish",
    "total_float",
    "free_float",
    "is_critical",
    "actual_start",
    "actual_finish",
    "optimistic_duration",
    "most_likely_duration",
    "pessimistic_duration",
    "estimate_status",
    "sprint",
    "story_points",
    "remaining_points",
    "type",
    "governance_class",
    "delivery_mode",
    "executor_kind",
    "agent_state",
    "server_version",
)


class TaskScheduleRowSerializer(serializers.ModelSerializer[Task]):
    """One task in the Schedule bootstrap projection (#3382).

    The bar-drawing subset of :class:`TaskSerializer`: the stored scheduling
    columns, the hierarchy facts (``parent_id``, ``is_summary``, ``is_phase``),
    the rolled-up ``percent_complete`` a summary or milestone shows, and the
    assignment and label pills the Schedule grid draws beside the bar.

    What it leaves out is the point: every per-row correlated subquery the full
    list annotates (notes, risks, external links, overallocation, readiness,
    blockers, baselines, custom fields, sprint scope changes, edit capabilities).
    A client that needs those reads the full task list or the task detail.

    The hierarchy fields are NOT annotations here. The bootstrap view derives them
    in one Python pass over the project's ``wbs_path`` set and sets them on each
    instance (see ``TaskViewSet.schedule_bootstrap``), because the full list's
    per-row ltree subqueries are the dominant cost of a whole-project read. The
    values are the same ones those subqueries return: the derivation is a set
    lookup over the same rows, not a second copy of a rule.
    """

    is_summary = serializers.BooleanField(read_only=True, default=False)
    is_phase = serializers.BooleanField(read_only=True, default=False)
    parent_id = serializers.UUIDField(read_only=True, allow_null=True, default=None)
    duration_is_placeholder = serializers.BooleanField(
        source="has_placeholder_duration", read_only=True, help_text=DURATION_IS_PLACEHOLDER_HELP
    )
    recurrence_template_id = serializers.UUIDField(
        read_only=True, allow_null=True, default=None, help_text=RECURRENCE_TEMPLATE_ID_HELP
    )
    status_source = serializers.SerializerMethodField()
    remaining_duration = serializers.SerializerMethodField()
    effective_start_floor = serializers.SerializerMethodField()
    short_id_display = serializers.SerializerMethodField()
    assignments = TaskAssignmentSerializer(many=True, read_only=True)
    labels = TaskLabelChipSerializer(many=True, read_only=True)

    class Meta:
        model = Task
        fields = [
            *TASK_SCHEDULE_ROW_COLUMNS,
            "effective_start_floor",
            "is_summary",
            "is_phase",
            "parent_id",
            "recurrence_template_id",
            "status_source",
            "remaining_duration",
            "short_id_display",
            "assignments",
            "labels",
        ]
        read_only_fields = fields
        # Restated for the PII gate (check-pii-exposure), which cannot resolve
        # `read_only_fields = fields`: the three User FKs are read-only here.
        extra_kwargs = {
            "assignee": {"read_only": True},
            "blocked_by": {"read_only": True},
            "on_behalf_of": {"read_only": True},
            "governance_class": {"help_text": GOVERNANCE_CLASS_HELP},
        }

    def _full(self) -> TaskSerializer:
        # The per-field rules below are delegated to TaskSerializer, not restated, so
        # the two projections cannot drift on a value they share. Built once per
        # serializer; DRF binds a serializer's fields lazily, so this costs nothing
        # until a getter runs.
        full = getattr(self, "_full_serializer", None)
        if full is None:
            full = TaskSerializer(context=self.context)
            self._full_serializer = full
        return full

    def get_status_source(self, obj: Task) -> str:
        """'derived' | 'none' | 'committed' — the same rule as the full list (#3531)."""
        return self._full().get_status_source(obj)

    def get_remaining_duration(self, obj: Task) -> int:
        """Working days of remaining work (ADR-0752 §2), via the full serializer."""
        return self._full().get_remaining_duration(obj)

    @extend_schema_field(
        serializers.DateField(allow_null=True, help_text=EFFECTIVE_START_FLOOR_HELP)
    )
    def get_effective_start_floor(self, obj: Task) -> str | None:
        """The engine's start floor, via the full serializer (ADR-0168)."""
        return self._full().get_effective_start_floor(obj)

    def get_short_id_display(self, obj: Task) -> str:
        """Compact in-project reference, e.g. ``T-8`` (#2430), via the full serializer."""
        return self._full().get_short_id_display(obj)

    def to_representation(self, instance: Task) -> dict[str, Any]:
        """Apply the full list's rolled-up percent and its agent capability strip.

        ``percent_complete`` on a summary is the leaf rollup and on a milestone the
        sprint rollup (ADR-0074); the view stashes both as ``_schedule_percent``
        so this row draws the same progress fill the full list would. The resource
        strip (#4814) drops ``assignments`` for an agent without Resources read,
        exactly as ``TaskSerializer.to_representation`` does.
        """
        data = super().to_representation(instance)
        percent = getattr(instance, "_schedule_percent", None)
        if percent is not None:
            data["percent_complete"] = percent
        from trueppm_api.apps.projects.agent_scope import strip_resource_task_fields

        return strip_resource_task_fields(data, self.context.get("request"))


class TaskScheduleBootstrapSerializer(serializers.Serializer[Any]):
    """Envelope of ``GET /api/v1/schedule-tasks/`` (#3382).

    ``results`` is every live task in the project, unpaginated, in the same
    order the full task list returns (numeric WBS order, then name). It is the
    standard page-number envelope with ``next`` and ``previous`` always null — the
    whole project is one page — so a client's one pagination helper reads it
    unchanged. ``count`` is the number of rows in ``results`` (after any agent
    narrowing), not a total from a separate read, so comparing it with
    ``results`` proves nothing; completeness comes from the route itself, which
    answers the whole project or refuses (``400 schedule_too_large``, ``404``).
    """

    count = serializers.IntegerField()
    next = serializers.CharField(allow_null=True)
    previous = serializers.CharField(allow_null=True)
    results = TaskScheduleRowSerializer(many=True)


class ExcludedPhaseSerializer(serializers.Serializer[Any]):
    """One top-level template row the adopter chose not to write (ADR-1720)."""

    wbs_path = serializers.CharField(help_text="The row's position in the template.")
    name = serializers.CharField(allow_blank=True)
