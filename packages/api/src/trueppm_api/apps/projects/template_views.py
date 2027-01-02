"""Project template gallery, publish, apply and undo (ADR-0789, #2729).

RBAC follows ADR-0773's matrix, which already decided this before any code:
**"Apply a template" is Admin+** (Owner and Admin; Viewer, Member and Scheduler
cannot). Publishing is likewise Admin+ on the source project. *Reading* the gallery
needs only authentication and — for a program-scoped template — live membership in
that program (#4005); a Member should be able to see what skeletons exist without
being able to fire one at a project, but only for programs they actually belong to.
Workspace-wide templates (``program`` null) stay visible to every authenticated
caller regardless of program membership.

Publishing a **new version** of an existing template needs more than Admin on the
source project, which any account can give itself by creating one (#5302): the
caller must also be that row's publisher or a workspace admin, and the new row
must land in the same pool (same program, or both workspace-wide). **Retiring** a
template takes the same authority over the row, and no project role (ADR-1720).
"""

from __future__ import annotations

import uuid
from typing import Any, cast

from django.core.exceptions import ValidationError as DjangoValidationError
from django.db.models import Case, Count, Exists, IntegerField, OuterRef, Q, QuerySet, Value, When
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiParameter,
    OpenApiResponse,
    extend_schema,
    extend_schema_field,
    extend_schema_view,
    inline_serializer,
)
from rest_framework import serializers, status, viewsets
from rest_framework.decorators import action
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response

from trueppm_api.apps.access.models import ProgramMembership, Role
from trueppm_api.apps.access.permissions import (
    IsProjectNotArchived,
    _membership_role,
    assert_project_not_archived,
    role_can_undo_batch_operation,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects.ledger_undoability import (
    LEDGER_LIST_SCHEMA,
    BatchLedgerUndoabilityMixin,
)
from trueppm_api.apps.projects.methodology_advisory import METHODOLOGY_ADVISORY_NOTE
from trueppm_api.apps.projects.models import (
    Methodology,
    Project,
    ProjectTemplate,
    TemplateApplication,
    TemplateApplicationStatus,
    TemplateSource,
)
from trueppm_api.apps.projects.program_access import program_of
from trueppm_api.apps.projects.program_views import SeedImportThrottle
from trueppm_api.apps.projects.project_templates import (
    OUTLINE_KIND_GATE,
    OUTLINE_KIND_MILESTONE,
    OUTLINE_KIND_PHASE,
    OUTLINE_KIND_TASK,
    PhaseExclusionError,
    TemplateStructureError,
    extract_structure,
    outline_structure,
    resolve_excluded_phases,
    summarize_structure,
    validate_structure,
)
from trueppm_api.apps.projects.refusal_codes import BatchUndoBlockedReason
from trueppm_api.apps.projects.serializers import ExcludedPhaseSerializer
from trueppm_api.apps.projects.template_services import (
    APPLY_IN_PROGRESS_CODE,
    TEMPLATE_RETIRED_CODE,
    enqueue_template_apply,
    refuse_retired_template,
    retire_template,
    template_versions,
    undo_template_application,
)
from trueppm_api.apps.workspace.models import AuditEventType
from trueppm_api.apps.workspace.permissions import is_workspace_admin
from trueppm_api.apps.workspace.services import record_audit_event
from trueppm_api.core.openapi import (
    state_refusal_400,
    undo_summary_schema,
    validation_envelope_400,
)
from trueppm_api.core.pagination import TotalOrderPageMixin
from trueppm_api.core.request_body import object_body

ORIGIN_TRUEPPM = "trueppm"
ORIGIN_WORKSPACE = "workspace"
ORIGIN_PROGRAM = "program"
TEMPLATE_ORIGIN_CHOICES = [
    (ORIGIN_TRUEPPM, "TruePPM"),
    (ORIGIN_WORKSPACE, "Workspace"),
    (ORIGIN_PROGRAM, "Program"),
]

#: Shared by the outline and the preview, so the two publish one schema component.
OUTLINE_KIND_CHOICES = [
    (OUTLINE_KIND_PHASE, "Phase"),
    (OUTLINE_KIND_GATE, "Gate"),
    (OUTLINE_KIND_MILESTONE, "Milestone"),
    (OUTLINE_KIND_TASK, "Task"),
]

# Shared user-facing response details.
_NO_SUCH_PROJECT_DETAIL = "No such project."

#: `apply` and `undo` both refuse for two unrelated reasons that share a status
#: code. Spelling them out is the difference between a client retrying usefully
#: and a client retrying forever (#3354).
_ARCHIVED_403 = (
    "Two causes, and a client must tell them apart: the caller is below Project "
    "Manager (Admin) on the project, **or** the project is archived. The archived "
    "case clears for no role — including Owner — so escalating the caller will "
    "never succeed; the project has to be unarchived (#3354)."
)


def _publish_inputs(data: Any) -> tuple[Any, str, Any]:
    """Read and type-check ``publish``'s three body fields, before any project read.

    Split out of ``publish`` only to keep it readable; the order matters and is
    preserved — every check here runs *before* the project lookup and therefore
    before ``_require_project_admin``, so an unauthorized caller still cannot use a
    malformed body to learn whether a project exists.

    Same type-confusion class as #2785: a JSON list/dict/number is truthy, so
    ``(value or "")`` hands it straight to .strip() / slicing and raises
    AttributeError, and a non-string pk reaches UUIDField.to_python, which raises
    Django's ValidationError — not one of the ValueError/TypeError caught by the
    caller, and not something DRF converts. All three are 500s on input that has to
    be a 400.

    Returns:
        The raw project pk, the stripped name, and the raw description.
    """
    project_id = data.get("project")
    raw_name = data.get("name")
    raw_description = data.get("description")
    for field, value in (
        ("project", project_id),
        ("name", raw_name),
        ("description", raw_description),
    ):
        if value is not None and not isinstance(value, str):
            raise ValidationError({field: "Must be a string."})

    name = (raw_name or "").strip()
    if not project_id or not name:
        raise ValidationError({"detail": "Both `project` and `name` are required."})
    return project_id, name, raw_description


def _may_revise_template(template: ProjectTemplate, user: Any) -> bool:
    """Whether ``user`` holds authority over ``template`` itself: supersede it, or retire it.

    Its publisher, or a workspace admin. ``owner`` stands in when ``published_by`` is
    empty; a row with neither (a bundled starter) is a workspace admin's alone. The
    admin test is the stored workspace role, not the self-grantable ``IsOrgAdmin``
    derivation.
    """
    publisher_id = template.published_by_id or template.owner_id
    return publisher_id == user.pk or is_workspace_admin(user)


def _supersede_refusal(existing: ProjectTemplate, program: Any, user: Any) -> str | None:
    """Why ``user`` may not publish a new version of ``existing``; None when they may.

    Admin on the source project says nothing about authority over somebody else's
    template, because anyone can create a project and own it (#5302). Two rules:

    * **Same pool only**, for every caller including a workspace admin. A
      program-scoped successor to a workspace-wide row would mark the original
      superseded for everyone while the replacement is visible to one program.
    * **Publisher or workspace admin**: :func:`_may_revise_template`.
    """
    if existing.program_id != (program.pk if program is not None else None):
        return (
            f"“{existing.name}” is a workspace-wide template, and a project inside a "
            "program cannot publish a new version of it. Give this one a different name."
        )
    if _may_revise_template(existing, user):
        return None
    return (
        f"Only the publisher of “{existing.name}” or a workspace admin can publish a "
        "new version of it. Give this one a different name."
    )


#: A collision with a template the caller cannot see: no id, no version (#5306).
_HIDDEN_NAME_TAKEN = "A template with this name already exists. Give this one a different name."


def _name_collision(program: Any, name: str) -> ProjectTemplate | None:
    """The row ``name`` collides with for a publish from a project in ``program``.

    Shared by ``publish`` and ``publish_preview`` so the preview cannot report a row
    the publish itself would never consider (#5306). The pool is this program's
    templates plus the workspace-wide ones (#3309); own-program rows outrank
    workspace-wide ones so a program extends ITS chain on a tie. A retired row still
    holds its name: projects seeded from "Rollout v3" name it that way forever, so a
    second, unrelated "Rollout v1" would make that record ambiguous. Publishing the name
    again continues the chain instead (ADR-1720).
    """
    return (
        ProjectTemplate.objects.filter(Q(program=program) | Q(program__isnull=True), name=name)
        .annotate(
            _shared_pool=Case(
                When(program__isnull=True, then=Value(1)),
                default=Value(0),
                output_field=IntegerField(),
            )
        )
        .order_by("_shared_pool", "-version")
        .first()
    )


def _may_identify_template(row: ProjectTemplate, user: Any) -> bool:
    """Whether a collision report may name ``row``'s id and version to ``user``.

    Admin on a project inside a program is not program membership, and the gallery
    hides that program's templates from a non-member. Guessing a name must not hand
    back what the gallery withholds (#5306). The row's own publisher already knows it.
    """
    if row.program_id is None or user.pk in (row.published_by_id, row.owner_id):
        return True
    if is_workspace_admin(user):
        return True
    return (
        ProgramMembership.live()
        .filter(user=user, program_id=row.program_id, program__is_deleted=False)
        .exists()
    )


# ---------------------------------------------------------------------------
# Request declarations for the two hand-parsed bodies (#3319)
# ---------------------------------------------------------------------------
#
# Both handlers read their body themselves — ``object_body(request)`` plus
# ``_publish_inputs`` — rather than through a serializer, and both were previously
# declared ``request=None``. That is worse than a missing error branch: the
# published contract said the endpoint accepts nothing, so a generated client had
# no way to send the field the endpoint *requires*, and ``apply`` answered
# ``{"project": "This field is required."}`` naming a field the schema had never
# mentioned.
#
# These serializers are **declaration-only** — nothing calls ``is_valid()`` on
# them, and the handlers' own checks stay the source of truth for what is
# accepted. They exist so the schema states the shape those checks enforce. Keep
# them in step with ``_publish_inputs`` / ``apply``: a field added to one and not
# the other puts the contract back out of sync, which is the defect this fixes.
# Declaring a body also brings both operations under #3286's automatic 400
# injection, so the refusal each already emits is now typed for a client.
_PublishRequestSerializer = inline_serializer(
    name="ProjectTemplatePublish",
    fields={
        "project": serializers.UUIDField(
            help_text="Project whose shape is frozen into the template. Required."
        ),
        "name": serializers.CharField(
            help_text=(
                "Template name. Required, whitespace-stripped, and truncated to 200 "
                "characters rather than rejected when longer."
            )
        ),
        "description": serializers.CharField(
            required=False,
            allow_blank=True,
            allow_null=True,
            help_text="Truncated to 2000 characters rather than rejected when longer.",
        ),
        "source_kind": serializers.ChoiceField(
            choices=TemplateSource.choices,
            required=False,
            help_text="Provenance chip. Defaults to `workspace`.",
        ),
        "new_version": serializers.BooleanField(
            required=False,
            help_text=(
                "Publish as the next version of an existing same-named template "
                "instead of receiving a 409. Read permissively: the strings "
                '`"true"` and `"1"` are also accepted, anything else is false.'
            ),
        ),
    },
)

_ApplyRequestSerializer = inline_serializer(
    name="ProjectTemplateApply",
    fields={
        "project": serializers.UUIDField(help_text="Project to seed from this template. Required."),
        "exclude_phases": serializers.ListField(
            child=serializers.CharField(),
            required=False,
            help_text=(
                "`wbs_path` of each top-level row to leave out, as the template's `outline` "
                "reports it. The row, everything under it and every link touching it are not "
                "written. Omit it, or send an empty list, to apply the whole template."
            ),
        ),
    },
)


def _exclude_phases_input(body: Any) -> list[str]:
    """``exclude_phases`` from an apply body, or a ``400`` naming the field.

    Checked by type rather than coerced: a bare string is iterable, so ``"12"`` would
    otherwise be read as the two rows ``1`` and ``2``.
    """
    value = body.get("exclude_phases", [])
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise ValidationError({"exclude_phases": "Must be a list of WBS paths."})
    return value


def _uuid_query_param(request: Request | None, name: str) -> uuid.UUID | None:
    """A UUID query parameter, or None when absent; a malformed one is a 400.

    Passed raw to a UUID column, a malformed value raises Django's
    ``ValidationError`` inside the queryset, which DRF does not convert — a 500 on
    input that has to be a 400 (the #2785 class). ``request`` may be unset during
    schema introspection, which reads no parameters.
    """
    raw = request.query_params.get(name) if request is not None else None
    if not raw:
        return None
    try:
        return uuid.UUID(raw)
    except ValueError as exc:
        raise ValidationError({name: "Must be an id (UUID)."}) from exc


def current_versions(qs: QuerySet[ProjectTemplate]) -> QuerySet[ProjectTemplate]:
    """Narrow ``qs`` to what the gallery offers: the newest version of each live chain.

    Drops retired rows and rows a later version replaced. One hop is enough:
    :func:`retire_template` stamps every earlier version too, so a retired successor
    never has a live predecessor to bring back.
    """
    return qs.filter(~_has_successor(), retired_at__isnull=True)


def _has_successor() -> Exists:
    """Whether a later version replaced this row, for everyone who can see this row.

    The successor must be in the same pool or workspace-wide. Before #3309 a program
    could supersede a row it did not own, and such a link must not hide the original
    from readers who cannot see its replacement.
    """
    return Exists(
        ProjectTemplate.objects.filter(
            Q(program__isnull=True) | Q(program=OuterRef("program")),
            supersedes=OuterRef("pk"),
            is_published=True,
        )
    )


def visible_to(qs: QuerySet[ProjectTemplate], user: Any) -> QuerySet[ProjectTemplate]:
    """Narrow ``qs`` to the published templates ``user`` may see.

    Workspace-wide templates, plus those of a program the user is a live member of; a
    workspace admin sees every one. Shared by the gallery, ``apply`` and the preview, so
    a template that is a 404 on one is a 404 on all of them. Superseded and retired rows
    are included: they stay readable by id, and ``apply`` refuses a retired one with a
    code rather than a 404. An unauthenticated or
    unresolvable caller gets the workspace-wide pool only, the most restrictive branch.
    """
    qs = qs.filter(is_published=True)
    if user is None or not getattr(user, "is_authenticated", False):
        return qs.filter(program__isnull=True)
    if is_workspace_admin(user):
        return qs
    member_program_ids = (
        ProgramMembership.live().filter(user=user, program__is_deleted=False).values("program_id")
    )
    return qs.filter(Q(program__isnull=True) | Q(program_id__in=member_program_ids))


def _flag(value: Any) -> bool:
    """Read a permissive boolean off attacker-shaped ``request.data``.

    Non-string input is the #2795 container-type class: a JSON list or dict is
    truthy and reaches ``.lower()`` as an AttributeError 500. Coerced through
    ``str`` so every shape lands on False rather than on a stack trace.
    """
    return str(value).lower() in {"true", "1"}


class ProjectTemplateSerializer(serializers.ModelSerializer[ProjectTemplate]):
    """Gallery row. ``structure`` is deliberately **not** exposed.

    The gallery renders a name, a description, a provenance chip, a methodology,
    and what the template carries — never the document itself. Publishing the
    structure on a list endpoint would put a whole project's shape (task names
    included) in front of anyone who can read the gallery, which is a wider
    audience than the source project's members.
    """

    task_count = serializers.SerializerMethodField()
    provenance = serializers.SerializerMethodField()
    origin = serializers.SerializerMethodField()
    methodology = serializers.SerializerMethodField()
    counts = serializers.SerializerMethodField()
    usage_count = serializers.SerializerMethodField()
    published_by_name = serializers.SerializerMethodField()
    source_project_name = serializers.SerializerMethodField()
    is_superseded = serializers.SerializerMethodField()
    can_retire = serializers.SerializerMethodField()

    class Meta:
        model = ProjectTemplate
        fields = [  # noqa: RUF012
            "id",
            "name",
            "description",
            "source_kind",
            "provenance",
            "origin",
            "carries",
            "methodology",
            "task_count",
            "version",
            "program",
            "is_published",
            "published_at",
            "published_by",
            "published_by_name",
            "source_project",
            "source_project_name",
            "supersedes",
            "is_superseded",
            "retired_at",
            "can_retire",
            "counts",
            "usage_count",
        ]
        # `name`, `description`, `program` and `is_published` are absent from this
        # list, so the serializer would accept them on a write. That is safe ONLY
        # because `ProjectTemplateViewSet` is a `ReadOnlyModelViewSet` whose one
        # write door is `publish`, which builds the row itself and never calls
        # `is_valid()` here. Turning the viewset into a `ModelViewSet` would make all
        # four writable under the class's bare `IsAuthenticated` — any user could
        # rename, re-scope into another program, or unpublish somebody else's
        # template — with nothing failing. Add them here before adding any write
        # route (#3316, #3039).
        read_only_fields = [  # noqa: RUF012
            "id",
            "source_kind",
            "provenance",
            "origin",
            "carries",
            "methodology",
            "task_count",
            "version",
            "published_at",
            "published_by",
            "published_by_name",
            "source_project",
            "source_project_name",
            "supersedes",
            "is_superseded",
            "retired_at",
            "can_retire",
            "counts",
            "usage_count",
        ]

    @extend_schema_field(
        inline_serializer(
            name="ProjectTemplateCounts",
            fields={
                "task_count": serializers.IntegerField(),
                "phase_count": serializers.IntegerField(),
                "gate_count": serializers.IntegerField(),
                "milestone_count": serializers.IntegerField(),
                "dependency_count": serializers.IntegerField(),
                "three_point_count": serializers.IntegerField(
                    help_text=(
                        "Tasks that carry an optimistic / most likely / pessimistic "
                        "range. 0 means a forecast from this template has no P50 or P80."
                    )
                ),
                "methodology": serializers.CharField(allow_null=True),
                "carries": serializers.ListField(child=serializers.CharField()),
            },
        )
    )
    def get_counts(self, obj: ProjectTemplate) -> dict[str, Any]:
        """Tasks, phases, gates and dependencies, off the frozen document (#2909).

        Server-side because the publish inventory and the gallery's carries
        summary are both screens whose credibility rests on a number, and a
        client-side walk of a filtered tree would produce a different one.
        """
        return summarize_structure(obj.structure or {})

    def get_usage_count(self, obj: ProjectTemplate) -> int:
        """Projects created from this template — the PMO's only house-standard signal.

        Annotated on the queryset where one is available; falls back to a count so
        a serializer used outside the gallery (the publish response) still answers.
        Undone applications are excluded: a template whose seeding was reversed
        was not adopted, and counting it would overstate the standard.
        """
        annotated = getattr(obj, "adoption_count", None)
        if annotated is not None:
            return int(annotated)
        return obj.applications.filter(
            status=TemplateApplicationStatus.SUCCESS, undone_at__isnull=True
        ).count()

    def get_published_by_name(self, obj: ProjectTemplate) -> str:
        user = obj.published_by or obj.owner
        if user is None:
            return ""
        return str(getattr(user, "display_name", "") or getattr(user, "username", ""))

    def get_source_project_name(self, obj: ProjectTemplate) -> str:
        """Name of the project this was frozen from, or '' once it is gone.

        Empty rather than absent when the FK has been nulled by a project
        deletion: the provenance line simply drops, and the template still works.
        """
        return obj.source_project.name if obj.source_project else ""

    def get_is_superseded(self, obj: ProjectTemplate) -> bool:
        """A later version replaced this one, so the gallery no longer offers it.

        It stays readable by id: projects already created from it are why it must
        remain legible."""
        annotated = getattr(obj, "has_successor", None)
        if annotated is not None:
            return bool(annotated)
        return ProjectTemplate.objects.filter(_has_successor(), pk=obj.pk).exists()

    def get_can_retire(self, obj: ProjectTemplate) -> bool:
        """Whether this caller may retire it now: the ``retire`` action's own rule.

        False once retired, and for a caller who is neither its publisher nor a
        workspace admin. The admin lookup is memoized per response, so a gallery page
        costs one query for it and not one per row.
        """
        request = self.context.get("request")
        user = getattr(request, "user", None)
        if obj.retired_at is not None or user is None or not user.is_authenticated:
            return False
        if (obj.published_by_id or obj.owner_id) == user.pk:
            return True
        if "_is_workspace_admin" not in self.context:
            cast("dict[str, Any]", self.context)["_is_workspace_admin"] = is_workspace_admin(user)
        return bool(self.context["_is_workspace_admin"])

    def get_task_count(self, obj: ProjectTemplate) -> int:
        """How many rows adopting this would write — the one number that decides adoption.

        Read off the stored document rather than counted in SQL: the structure is
        frozen at publish, so there is nothing to join against and no count that
        could disagree with what apply will actually write.
        """
        structure = obj.structure or {}
        tasks = structure.get("tasks")
        return len(tasks) if isinstance(tasks, list) else 0

    @extend_schema_field(
        {
            "type": "string",
            "description": (
                "The methodology the source project carried at publish time; HYBRID "
                "when the template does not record one. " + METHODOLOGY_ADVISORY_NOTE
            ),
        }
    )
    def get_methodology(self, obj: ProjectTemplate) -> str:
        """The methodology the source project carried at publish time (ADR-0791).

        Read off the frozen ``structure`` document, mirroring ``get_task_count`` —
        never re-queries the (possibly since-edited/archived/deleted) source
        project, and can never disagree with what ``apply`` will actually seed.
        Falls back to ``Methodology.HYBRID`` (never null) for a structure written
        before this key existed, or one edited outside the publish path — Hybrid is
        the lossless default everywhere else in the methodology chain
        (``methodology.DEFAULT_METHODOLOGY``), so an unresolved template under-hides
        rather than over-hides tabs.
        """
        structure = obj.structure or {}
        methodology = structure.get("methodology")
        return methodology if methodology in Methodology.values else Methodology.HYBRID

    @extend_schema_field(
        serializers.ChoiceField(
            choices=TEMPLATE_ORIGIN_CHOICES,
            help_text=(
                "Where the template comes from, for a source filter: `trueppm` ships with "
                "the product, `program` is offered only inside one program, `workspace` "
                "is every other one."
            ),
        )
    )
    def get_origin(self, obj: ProjectTemplate) -> str:
        """Which pool a picker files this template under.

        Not derivable from ``source_kind``: a workspace admin may publish a community
        template too. A shipped starter was never extracted from a project, so it is the
        one document without an ``extracted_at`` stamp.
        """
        if obj.program_id is not None:
            return ORIGIN_PROGRAM
        shipped = obj.source_kind == TemplateSource.COMMUNITY and not (obj.structure or {}).get(
            "extracted_at"
        )
        return ORIGIN_TRUEPPM if shipped else ORIGIN_WORKSPACE

    def get_provenance(self, obj: ProjectTemplate) -> str:
        """The chip label — "Workspace" / "Community" / "Yours".

        ``source_kind`` is stored, so two readers agree on Workspace and Community.
        *Yours* is the one label additionally narrowed at read time, because it is
        the only one that is genuinely relative to who is asking (ADR-0789 §2).
        """
        request = self.context.get("request")
        user = getattr(request, "user", None)
        if obj.source_kind == TemplateSource.PERSONAL:
            if user is not None and obj.owner_id == getattr(user, "id", None):
                return "Yours"
            # Somebody else's personal template that has been shared into view:
            # it is not "Yours", and calling it Workspace would overstate its
            # standing. Name the publisher's tier honestly.
            return "Community"
        return TemplateSource(obj.source_kind).label


_OUTLINE_ITEMS = inline_serializer(
    name="ProjectTemplateOutlineItem",
    many=True,
    fields={
        "name": serializers.CharField(help_text="The row name apply will write, verbatim."),
        "kind": serializers.ChoiceField(
            choices=OUTLINE_KIND_CHOICES,
            help_text=(
                "`phase` has structural children; `gate` is a gated milestone; "
                "`milestone` is any other milestone; everything else is `task`."
            ),
        ),
        "depth": serializers.IntegerField(
            help_text="WBS depth, 0 for a top-level row.", min_value=0
        ),
        "wbs_path": serializers.CharField(
            allow_blank=True,
            help_text="Position in the template. What `exclude_phases` takes for a top-level row.",
        ),
    },
)


_VERSION_ITEMS = inline_serializer(
    name="ProjectTemplateVersion",
    many=True,
    fields={
        "id": serializers.UUIDField(),
        "version": serializers.IntegerField(),
        "published_at": serializers.DateTimeField(),
        "retired_at": serializers.DateTimeField(allow_null=True),
    },
)


class ProjectTemplateDetailSerializer(ProjectTemplateSerializer):
    """One template, plus the names, kinds and depths of the rows applying it writes.

    The outline is returned on the detail read only; the gallery list leaves it
    out. The template's frozen document itself is never returned.
    """

    # Why this shape (#3084): names are not a wider disclosure than publishing
    # already made -- the ``publish`` action records a ``TEMPLATE_PUBLISHED`` audit
    # event precisely because it puts the source project's task names in front of
    # everyone who can see the template, and any Admin who applies it gets every
    # name written into their own project. What stays withheld is everything else
    # the document holds (notes, durations, the dependency edges). It is
    # detail-only rather than on every gallery row because a template carries up
    # to ``MAX_TEMPLATE_NODES`` rows, which would multiply the gallery's payload
    # by its largest template for a list the card shows collapsed by default.
    outline = serializers.SerializerMethodField()
    versions = serializers.SerializerMethodField()

    class Meta(ProjectTemplateSerializer.Meta):
        fields = [*ProjectTemplateSerializer.Meta.fields, "outline", "versions"]  # noqa: RUF012
        read_only_fields = [  # noqa: RUF012
            *ProjectTemplateSerializer.Meta.read_only_fields,
            "outline",
            "versions",
        ]

    @extend_schema_field(_VERSION_ITEMS)
    def get_versions(self, obj: ProjectTemplate) -> list[dict[str, Any]]:
        """The whole supersede chain, newest first, this row included.

        How a reader gets from the version the gallery offers to the one an older
        project was seeded from, which the gallery no longer lists.
        """
        return [
            {
                "id": str(row.pk),
                "version": row.version,
                "published_at": row.published_at,
                "retired_at": row.retired_at,
            }
            for row in template_versions(obj)
        ]

    @extend_schema_field(_OUTLINE_ITEMS)
    def get_outline(self, obj: ProjectTemplate) -> list[dict[str, Any]]:
        """Off the frozen document ``apply`` materializes — never a second list."""
        return outline_structure(obj.structure or {})


class TemplateApplicationSerializer(
    BatchLedgerUndoabilityMixin, serializers.ModelSerializer[TemplateApplication]
):
    """The adoption record — also what the Start sheet polls while seeding runs."""

    excluded_phases = ExcludedPhaseSerializer(
        many=True, read_only=True, help_text="Top-level rows left out of this apply."
    )
    template_retired = serializers.SerializerMethodField()

    class Meta:
        model = TemplateApplication
        fields = [  # noqa: RUF012
            "id",
            "template",
            "template_name",
            "template_version",
            "template_retired",
            "project",
            "applied_by",
            "status",
            "is_undoable",
            "undo_blocked_reason",
            "excluded_phases",
            "result_summary",
            "error_detail",
            "created_at",
            "completed_at",
            "undone_at",
        ]
        read_only_fields = fields

    @extend_schema_field(serializers.BooleanField())
    def get_template_retired(self, obj: TemplateApplication) -> bool:
        """The template has been retired since, so applying it again would 409.

        ``False`` when ``template`` is null: that template is gone, not retired.
        """
        return obj.template is not None and obj.template.retired_at is not None

    def status_block_reason(self, obj: Any) -> str:
        if obj.status == TemplateApplicationStatus.UNDONE:
            return BatchUndoBlockedReason.ALREADY_UNDONE.value
        if obj.status != TemplateApplicationStatus.SUCCESS:
            return BatchUndoBlockedReason.NOT_COMPLETED.value
        return BatchUndoBlockedReason.NONE.value


class TemplateApplicationUndoSerializer(TemplateApplicationSerializer):
    """The adoption record **plus** the ``undo`` summary the action returns (#3416).

    The handler builds its body as ``data = self.get_serializer(application).data``
    then ``data["undo"] = summary``, so the bare ``TemplateApplicationSerializer``
    published as the ``200`` gave a typed client no field for the deleted/kept split
    — and that split is the whole point of the call here, because undo deliberately
    *keeps* rows a person has since edited (ADR-0786 §4). A client that cannot read
    ``kept`` cannot tell a full reversal from a partial one.
    """

    undo = serializers.SerializerMethodField()

    class Meta(TemplateApplicationSerializer.Meta):
        fields = [*TemplateApplicationSerializer.Meta.fields, "undo"]  # noqa: RUF012

    @extend_schema_field(
        undo_summary_schema(
            "What the undo did to the rows this application wrote.",
            deleted="Rows removed — written by the application and untouched since.",
            kept=(
                "Rows left alone because someone has edited or deleted them since, or "
                "because they sit above a row that stays."
            ),
        )
    )
    def get_undo(self, obj: TemplateApplication) -> dict[str, int]:
        """The persisted summary, for a caller that serializes a row outside the action.

        Not what the action returns: ``undo_template_application`` short-circuits an
        application that created no rows and returns ``{"deleted": 0, "kept": 0}``
        without persisting a summary, so the action's live value is authoritative and
        this is the best a later reader can do.
        """
        return dict((obj.result_summary or {}).get("undo") or {})


@extend_schema_view(
    list=extend_schema(
        responses={
            200: ProjectTemplateSerializer,
            400: validation_envelope_400(
                "A `program` or `source_project` filter that is not a UUID. Keyed by "
                "the parameter's name."
            ),
        },
        parameters=[
            OpenApiParameter(
                "program",
                OpenApiTypes.UUID,
                description=(
                    "Narrow to this program's templates plus the workspace-wide ones. "
                    "Cannot widen past the caller's program memberships. A malformed "
                    "id is a 400 for either filter."
                ),
            ),
            OpenApiParameter(
                "source_project",
                OpenApiTypes.UUID,
                description=(
                    "Only templates published from this project — the project "
                    "Settings → Templates version list. Narrows the caller's visible "
                    "pool; it never reveals a template the caller could not otherwise "
                    "list."
                ),
            ),
            OpenApiParameter(
                "all_versions",
                OpenApiTypes.BOOL,
                description=(
                    "Also list superseded and retired versions. By default only the "
                    "newest version of each template that is not retired is listed. "
                    "Combine with `source_project` for one project's publishing history."
                ),
            ),
        ],
    ),
    retrieve=extend_schema(
        responses={200: ProjectTemplateDetailSerializer},
        description=(
            "One template, plus `outline`: the names of the rows applying it would "
            "write, in WBS order, and `versions`: its other versions, newest first. "
            "Superseded and retired versions stay readable here."
        ),
    ),
)
class ProjectTemplateViewSet(
    TotalOrderPageMixin, IdempotencyMixin, viewsets.ReadOnlyModelViewSet[ProjectTemplate]
):
    """Templates available to the caller, plus publish, apply and retire.

    **ReadOnly** on purpose, not for lack of ambition. A ``ModelViewSet`` here would
    inherit create / update / destroy under this class's ``IsAuthenticated``, which
    is the wrong gate for all three: any authenticated user could mint an empty
    template, or rename and delete somebody else's. Publishing has exactly one door
    (``publish``, Admin+ on the source project) and it is the door that runs the
    extraction. A published row is never edited: a correction is a new version, and
    ``retire`` (its publisher, or a workspace admin) withdraws one (ADR-1720).

    Apply is throttled on the existing ``seed_import`` scope rather than a new one
    (ADR-0789 §Context 3). Template apply is a third background seeding path
    alongside seed import and CSV/MS Project import; #2615 remains the issue that
    bounds per-user concurrency for all three. Reusing the scope inherits exactly
    the bound the other paths have today and keeps that fix in one place, instead
    of adding a fourth unbounded path.
    """

    serializer_class = ProjectTemplateSerializer
    permission_classes = [IsAuthenticated]  # noqa: RUF012

    def get_serializer_class(self) -> type[serializers.BaseSerializer[Any]]:
        """The detail read adds ``outline``; every other action keeps the gallery row."""
        if self.action == "retrieve":
            return ProjectTemplateDetailSerializer
        return ProjectTemplateSerializer

    def get_queryset(self) -> QuerySet[ProjectTemplate]:
        """Published templates in scope: workspace-wide, or a program the caller belongs to.

        A program-scoped template (``program`` set) is offered only inside that
        program (the invariant stated on :class:`ProjectTemplate`, ADR-0789) — a
        non-member must not be able to list, retrieve, or ``apply`` it (#4005). The
        membership check runs as a subquery (``ProgramMembership.live()`` filtered to
        the caller, projected to ``program_id``), not a Python-evaluated list, so it
        costs one extra join rather than N extra queries. Superusers bypass the
        membership floor, matching the existing admin-visibility precedent elsewhere
        in this app.

        ``?program=`` further narrows to a program's own templates *plus* the
        workspace-wide ones — a program-scoped gallery that hid the shared skeletons
        would be emptier than the user expects and would push them to republish
        duplicates. It narrows the already-membership-scoped queryset; it cannot
        widen it back out to a program the caller does not belong to.
        """
        qs: QuerySet[ProjectTemplate] = (
            ProjectTemplate.objects.select_related("owner", "published_by", "source_project")
            # One aggregate rather than a per-row count in the serializer: the
            # gallery renders every template at once, so a SerializerMethodField
            # doing its own query is N+1 by construction (#2909).
            # One EXISTS in the list query instead of one per row (#4309).
            .annotate(has_successor=_has_successor())
            .annotate(
                adoption_count=Count(
                    "applications",
                    filter=Q(
                        applications__status=TemplateApplicationStatus.SUCCESS,
                        applications__undone_at__isnull=True,
                    ),
                    distinct=True,
                )
            )
            # Provenance is the sort key as well as the chip (#2909): on a
            # workspace that has published its own shapes, those are the ones
            # worth reading first, and the bundled starters sort last. The chip
            # stays on every row regardless of position — order is a nudge, not
            # the information. Explicit rather than leaning on Meta.ordering,
            # which an annotate() drops and which paginates unordered.
            .order_by(
                Case(
                    When(source_kind=TemplateSource.COMMUNITY, then=Value(1)),
                    default=Value(0),
                    output_field=IntegerField(),
                ),
                "name",
                "-version",
            )
        )
        # `getattr(self.request, "user", None)` rather than `self.request.user`: schema
        # introspection (drf-spectacular resolving the `id` path parameter's type)
        # calls `get_queryset()` with `self.request` unset, and `IsAuthenticated`
        # already refuses a real unauthenticated caller before this method runs — the
        # same guard `DependencyViewSet.get_queryset()` (projects/views.py) uses for
        # the identical reason.
        qs = visible_to(qs, getattr(self.request, "user", None))
        program_id = _uuid_query_param(self.request, "program")
        if program_id:
            qs = qs.filter(Q(program_id=program_id) | Q(program__isnull=True))
        # Server-side rather than the client filtering page 1 of the whole gallery
        # (#3316): once the workspace pool passes one page, a project's own published
        # versions silently drop off its own Settings page. It only ever narrows the
        # membership-scoped queryset above, so it cannot surface a program-scoped
        # template the caller is not entitled to list.
        source_project_id = _uuid_query_param(self.request, "source_project")
        if source_project_id:
            qs = qs.filter(source_project_id=source_project_id)
        # The list only: every detail action has to reach a superseded or retired row,
        # to read it for an audit or to refuse it with a reason.
        if self.action == "list" and not _flag(self.request.query_params.get("all_versions")):
            qs = current_versions(qs)
        return qs

    def _require_project_admin(self, project: Project) -> None:
        """ADR-0773: publishing and applying are Admin+ on the project in question."""
        role = _membership_role(self.request, project.pk)
        if role is None or role < Role.ADMIN:
            raise PermissionDenied(
                "You need at least Project Manager role to publish or apply a template."
            )

    @extend_schema(
        request=_PublishRequestSerializer,
        responses={
            201: ProjectTemplateSerializer,
            403: OpenApiResponse(
                description=(
                    "The caller is below Project Manager (Admin) on the source project; "
                    "or sent ``new_version: true`` for a template they may not supersede "
                    "(they are neither its publisher nor a workspace admin, or it is "
                    "workspace-wide and the source project is in a program — choose a "
                    "different name); or sent ``source_kind: community`` without being "
                    "a workspace admin."
                )
            ),
            409: OpenApiResponse(
                description=(
                    "A template with this name already exists in the pool the caller "
                    "can see. Carries ``code: name_taken`` plus ``template`` and "
                    "``version``, both omitted when that template belongs to a "
                    "program the caller cannot see. ``next_version`` is present only "
                    "when the caller may "
                    "publish a new version of it — resend with ``new_version: true``. "
                    "Without it, choose a different name."
                )
            ),
        },
        description="Publish a project's shape as a reusable template.",
    )
    @action(detail=False, methods=["post"], url_path="publish")
    def publish(self, request: Request) -> Response:
        """Freeze a project's shape into a new template (or a new version of one).

        Extraction happens **here**, synchronously: it is a read of one project's
        tasks and edges, bounded by ``MAX_TEMPLATE_NODES``, and the publisher should
        learn immediately whether their project was too large rather than by polling.
        """
        body = object_body(request)
        project_id, name, raw_description = _publish_inputs(body)
        try:
            project = Project.objects.get(pk=project_id, is_deleted=False)
        # A malformed UUID raises Django's ValidationError, which DRF does not convert:
        # it reached the wire as a bare ``["Invalid input."]`` array (#5093), unlike
        # every other unknown-project path here.
        except (Project.DoesNotExist, ValueError, TypeError, DjangoValidationError) as exc:
            raise ValidationError({"project": _NO_SUCH_PROJECT_DETAIL}) from exc
        self._require_project_admin(project)

        try:
            structure = extract_structure(project)
            # The same check apply runs: a project whose links are cyclic or join a
            # summary to its own subtask must not publish into a template that then
            # refuses to apply (#4856).
            validate_structure(structure)
        except TemplateStructureError as exc:
            raise ValidationError({"project": str(exc)}) from exc

        source_kind = body.get("source_kind") or TemplateSource.WORKSPACE
        if source_kind not in TemplateSource.values:
            raise ValidationError({"source_kind": "Unknown provenance."})
        # `community` is the chip the bundled starters wear: a provenance claim an
        # ordinary publisher is not in a position to make (#5302).
        if source_kind == TemplateSource.COMMUNITY and not is_workspace_admin(request.user):
            raise PermissionDenied("Only a workspace admin can publish a community template.")

        # Republishing writes a NEW row, rather than editing in place (#2909). The
        # gallery then hides the old one, which stays readable by id (ADR-1720).
        # The projects already created from v1 are the only audit trail a PMO has
        # for why they look the way they do, and a version mutated under them turns
        # that trail into a lie. So a name that is already taken is a decision, not
        # an error to swallow: either publish a new version of that template, or
        # pick a different name.
        #
        # The lookup is scoped to the pool the publisher can actually SEE (#3309),
        # matching ``get_queryset``'s own narrowing (this program's templates plus
        # the workspace-wide ones). A name-only lookup reached across programs and
        # broke twice: Program B's republish superseded Program A's v1, so A's card
        # rendered the ``superseded`` chip because of a row A cannot see and cannot
        # find; and without ``new_version`` the 409 named — and gave the version of
        # — a template B has no access to. A supersede must only ever occur inside
        # a pool both parties can read.
        program = program_of(project)
        existing = _name_collision(program, name[:200])
        supersede = _flag(body.get("new_version"))
        if existing is not None:
            refusal = _supersede_refusal(existing, program, request.user)
            if not supersede:
                if not _may_identify_template(existing, request.user):
                    return Response(
                        {"code": "name_taken", "detail": _HIDDEN_NAME_TAKEN},
                        status=status.HTTP_409_CONFLICT,
                    )
                conflict = {
                    "code": "name_taken",
                    "detail": refusal
                    or (
                        f"“{existing.name}” already exists in this workspace "
                        f"(v{existing.version}{', retired' if existing.retired_at else ''}). "
                        f"Publish a new version of it, or "
                        f"give this one a different name."
                    ),
                    "template": str(existing.pk),
                    "version": existing.version,
                }
                # Only offer the next version to a caller who may actually publish it.
                if refusal is None:
                    conflict["next_version"] = existing.version + 1
                return Response(conflict, status=status.HTTP_409_CONFLICT)
            if refusal is not None:
                raise PermissionDenied(refusal)

        template = ProjectTemplate.objects.create(
            name=name[:200],
            description=(raw_description or "")[:2000],
            source_kind=source_kind,
            owner=cast("Any", request.user),
            published_by=cast("Any", request.user),
            program=program,
            source_project=project,
            supersedes=existing,
            version=(existing.version + 1) if existing is not None else 1,
            structure=structure,
            carries=structure.get("carries", []),
        )
        # A workspace-visible disclosure act: this puts one project's task names in
        # front of everyone in the workspace, and a new version changes what the
        # house shape resolves to for every future adopter. Written through the
        # ADR-0157 choke point, inside this request's transaction, so the log can
        # never claim a publish that rolled back.
        record_audit_event(
            event_type=AuditEventType.TEMPLATE_PUBLISHED,
            actor=request.user,
            target_type="project_template",
            target_id=template.pk,
            target_label=f"{template.name} v{template.version}",
            metadata={
                "version": template.version,
                "source_project": str(project.pk),
                "supersedes": str(existing.pk) if existing is not None else None,
                "task_count": len(structure.get("tasks", [])),
                "source_kind": source_kind,
            },
        )
        return Response(
            self.get_serializer(template).data,
            status=status.HTTP_201_CREATED,
        )

    @extend_schema(
        request=None,
        responses={
            200: ProjectTemplateSerializer,
            403: OpenApiResponse(
                description="The caller is neither this template's publisher nor a workspace admin."
            ),
        },
        description=(
            "Withdraw a template from the gallery, with every earlier version of it. "
            "Nothing is deleted: it stays readable by id, and projects already created "
            "from it keep their record, their divergence summary and their undo. New "
            "applications are refused. Retiring it again changes nothing. To bring the "
            "name back, publish a new version."
        ),
    )
    @action(detail=True, methods=["post"], url_path="retire")
    def retire(self, request: Request, pk: str | None = None) -> Response:
        """Retire this template and the versions before it (ADR-1720).

        Authority over the row, not over a project: Admin on a project is
        self-grantable by creating one (#5302), and retiring is workspace-visible.
        """
        template = self.get_object()
        if not _may_revise_template(template, request.user):
            raise PermissionDenied(
                f"Only the publisher of “{template.name}” or a workspace admin can retire it."
            )
        retire_template(template, retired_by=request.user)
        return Response(self.get_serializer(self.get_object()).data, status=status.HTTP_200_OK)

    @extend_schema(
        responses={
            200: OpenApiResponse(
                response={
                    "type": "object",
                    "properties": {
                        "task_count": {"type": "integer"},
                        "phase_count": {"type": "integer"},
                        "gate_count": {"type": "integer"},
                        "milestone_count": {"type": "integer"},
                        "dependency_count": {"type": "integer"},
                        "three_point_count": {"type": "integer"},
                        "methodology": {"type": "string", "nullable": True},
                        "carries": {"type": "array", "items": {"type": "string"}},
                        "name_taken": {"type": "boolean"},
                        "next_version": {"type": "integer", "nullable": True},
                        "existing_template": {
                            "type": "string",
                            "format": "uuid",
                            "nullable": True,
                        },
                    },
                    "required": [
                        "task_count",
                        "phase_count",
                        "gate_count",
                        "milestone_count",
                        "dependency_count",
                        "three_point_count",
                        "name_taken",
                        "next_version",
                        "existing_template",
                    ],
                },
                description=(
                    "Dry run: what publishing this project would carry — "
                    "{task_count, phase_count, gate_count, milestone_count, "
                    "dependency_count, three_point_count, methodology, carries, name_taken, "
                    "next_version, existing_template}. next_version is null when the "
                    "name is taken by a template the caller may not publish a new "
                    "version of; existing_template is null when the caller cannot see "
                    "it. Writes nothing."
                ),
            ),
            403: OpenApiResponse(description="Caller is not Admin+ on the project."),
        },
        description=(
            "Counts for the publish form, computed from the same extraction publish itself runs."
        ),
    )
    @action(detail=False, methods=["get"], url_path="publish-preview")
    def publish_preview(self, request: Request) -> Response:
        """The six counts the Settings page and the confirm step both show (#2909).

        Runs the **same** ``extract_structure`` the publish action runs, so the
        numbers on the confirm screen are the numbers that will be written — not
        a client-side walk of whatever the Grid currently has loaded, which a
        collapsed or filtered view would get wrong.

        Also reports whether the proposed name is taken, so the form can offer
        "publish as v3 instead" before the operator fills anything in rather than
        after a 409.
        """
        project_id = request.query_params.get("project")
        if not project_id:
            raise ValidationError({"project": "Required."})
        try:
            project = Project.objects.get(pk=project_id, is_deleted=False)
        except (Project.DoesNotExist, ValueError, TypeError, DjangoValidationError) as exc:
            raise ValidationError({"project": _NO_SUCH_PROJECT_DETAIL}) from exc
        self._require_project_admin(project)

        try:
            structure = extract_structure(project)
            # The same check apply runs: a project whose links are cyclic or join a
            # summary to its own subtask must not publish into a template that then
            # refuses to apply (#4856).
            validate_structure(structure)
        except TemplateStructureError as exc:
            raise ValidationError({"project": str(exc)}) from exc

        summary = summarize_structure(structure)
        proposed = (request.query_params.get("name") or "").strip()
        program = program_of(project)
        existing = _name_collision(program, proposed[:200]) if proposed else None
        visible = existing is not None and _may_identify_template(existing, request.user)
        next_version: int | None = 1
        if existing is not None:
            # Never offer "Publish vN" for a chain publish would refuse to extend.
            allowed = visible and _supersede_refusal(existing, program, request.user) is None
            next_version = existing.version + 1 if allowed else None
        summary["name_taken"] = existing is not None
        summary["next_version"] = next_version
        summary["existing_template"] = str(existing.pk) if existing and visible else None
        return Response(summary, status=status.HTTP_200_OK)

    @extend_schema(
        request=_ApplyRequestSerializer,
        responses={
            202: OpenApiResponse(
                response=inline_serializer(
                    name="TemplateApplyAccepted",
                    fields={
                        "queued": serializers.BooleanField(),
                        "application": serializers.UUIDField(),
                    },
                ),
                description="Seeding was queued; poll the template application.",
            ),
            403: OpenApiResponse(description=_ARCHIVED_403),
            409: OpenApiResponse(
                description=(
                    f"Nothing was queued. ``{TEMPLATE_RETIRED_CODE}``: the template is "
                    "retired, so pick one the gallery still lists. "
                    f"``{APPLY_IN_PROGRESS_CODE}``: this template is still being applied to "
                    "the project with a different ``exclude_phases``, or another template "
                    "is still being applied and the project has no rows yet. Wait for "
                    "that application to finish."
                )
            ),
        },
        description="Apply this template to a project. Returns 202; seeding runs async.",
    )
    @action(
        detail=True,
        methods=["post"],
        url_path="apply",
        throttle_classes=[SeedImportThrottle],
    )
    def apply(self, request: Request, pk: str | None = None) -> Response:
        """Queue a seeding job and hand back the application id.

        Returns ``202 {"queued": true}`` and **not** a Celery task id: dispatch is
        best-effort behind an outbox, so there may be no task id yet (or ever, for
        the delivery that gets dropped and re-dispatched by the drain). The
        application id is the durable handle — it exists the moment the request
        commits, and it is what the Start sheet polls.
        """
        template = self.get_object()
        body = object_body(request)
        project_id = body.get("project")
        if not project_id:
            raise ValidationError({"project": "This field is required."})
        try:
            project = Project.objects.get(pk=cast("Any", project_id), is_deleted=False)
        # `DjangoValidationError` is what `UUIDField.to_python` raises on a malformed
        # pk, and DRF does not convert it — without it in this tuple a non-UUID
        # `project` is a 500, reachable by any authenticated user because this line
        # runs before `_require_project_admin`. `publish_preview` above already caught
        # it; this call site had drifted (the #2785 class).
        except (Project.DoesNotExist, ValueError, TypeError, DjangoValidationError) as exc:
            raise ValidationError({"project": _NO_SUCH_PROJECT_DETAIL}) from exc
        self._require_project_admin(project)
        # The forward half of the same gap (#3354). `IsProjectNotArchived` cannot run
        # on this action: it resolves its target project from the request *body*, so
        # `has_permission` finds no `project_pk` kwarg and passes, and `get_object()`
        # returns the `ProjectTemplate` — which carries no `project_id` — so
        # `has_object_permission` reads None and passes too. Seeding a whole
        # template's worth of rows into an archived plan is the largest write in this
        # family and has to be refused explicitly. `enqueue_template_apply` repeats
        # the check for non-view callers (ADR-0184 defense-in-depth).
        #
        # Deliberately NOT applied to `publish`/`publish_preview` above: those read
        # the source project and write a workspace-level `ProjectTemplate` row. The
        # archived flag makes a plan read-only, and extracting a template from one is
        # a read of it.
        assert_project_not_archived(project)
        refuse_retired_template(template)

        # Re-validate here, not only at publish: `structure` is a JSONB column, so
        # the row can be edited by any path that reaches the database, and this is
        # the request that turns it into rows in somebody's project.
        try:
            validate_structure(template.structure)
        except TemplateStructureError as exc:
            raise ValidationError({"template": str(exc)}) from exc
        try:
            excluded = resolve_excluded_phases(template.structure, _exclude_phases_input(body))
        except PhaseExclusionError as exc:
            raise ValidationError({"exclude_phases": str(exc)}) from exc

        application = enqueue_template_apply(
            template,
            project,
            applied_by=cast("Any", request.user),
            excluded_phases=excluded,
        )
        return Response(
            {"queued": True, "application": str(application.id)},
            status=status.HTTP_202_ACCEPTED,
        )


@LEDGER_LIST_SCHEMA
class TemplateApplicationViewSet(
    IdempotencyMixin, viewsets.ReadOnlyModelViewSet[TemplateApplication]
):
    """Poll an application's progress, and undo it.

    Read is scoped to projects the caller is a member of — an application row names
    a project and a person, so an unscoped list would leak both.
    """

    serializer_class = TemplateApplicationSerializer
    # `undo` soft-deletes the task rows this application wrote, so this route is a
    # write path and takes the archived floor — the same gap #3354 found on the two
    # `batch_operation_views` ledgers, which were written to mirror this viewset's
    # shape and inherited its omission along with it. Reads pass untouched
    # (SAFE_METHODS), so the Start sheet can still poll an archived project's
    # application row. The project resolves from the object's `project_id` in
    # `has_object_permission`, not a URL kwarg — see `PasteManyOperationViewSet`.
    permission_classes = [IsAuthenticated, IsProjectNotArchived]  # noqa: RUF012

    def get_queryset(self) -> QuerySet[TemplateApplication]:
        from trueppm_api.apps.access.models import ProjectMembership

        member_project_ids = ProjectMembership.objects.filter(
            user=cast("Any", self.request.user), is_deleted=False, project__is_deleted=False
        ).values_list("project_id", flat=True)
        # The join is only for ``template.retired_at``. This route is polled every 2s, and
        # ``structure`` is the whole frozen plan.
        qs = (
            TemplateApplication.objects.filter(project_id__in=member_project_ids)
            .select_related("template")
            .defer("template__structure")
        )
        project_id = self.request.query_params.get("project")
        if project_id:
            qs = qs.filter(project_id=project_id)
        return qs

    @extend_schema(
        request=None,
        responses={
            200: TemplateApplicationUndoSerializer,
            400: state_refusal_400(
                "The application is not in a state that can be undone — it never "
                "reached SUCCESS, or it has already been undone. Verified against "
                "the status guard in ``undo`` (#3319). Also refused, with "
                "``unschedulable_change``, when removing the rows would leave a graph "
                "the recalculation refuses, such as an FF/SF link into a "
                "parent that an emptied task puts back in the schedule (#5046). Nothing "
                "is removed and the undo stays available. The same is true when the undo "
                "would remove no row at all.",
                codes=("unschedulable_change",),
            ),
            403: OpenApiResponse(description=_ARCHIVED_403),
        },
        description="Undo this application — removes the rows it wrote that nobody has edited.",
    )
    @action(detail=True, methods=["post"], url_path="undo")
    def undo(self, request: Request, pk: str | None = None) -> Response:
        """Reverse one application in a single step.

        Rows a person has since touched are **kept**, not deleted — see
        ``undo_template_application``. Undoing an application that never succeeded,
        or has already been undone, is a 400 rather than a silent no-op: the caller
        asked to reverse something and deserves to know it did not happen.
        """
        application = self.get_object()
        # Defers to `role_can_undo_batch_operation` rather than testing the ordinal
        # here: this is the same "may you reverse a recorded batch write" rule the
        # paste-many, cascade and CSV-import undos enforce, and three apply endpoints
        # now report it to the client as `can_undo`. An inline copy here is a second
        # implementation of a rule that is itself under revision (#3355) — #3353.
        #
        # `_require_project_admin` above is deliberately NOT folded in: it gates
        # PUBLISHING and APPLYING a template, a different rule that happens to share
        # today's ordinal (ADR-0773). Merging them would make one edit move two floors.
        #
        # Be explicit about what this call DOES couple, so #3355 has to confront it:
        # template apply/undo is the one SYMMETRIC member of the family (Admin+ both
        # ways), so lowering the shared batch-undo floor would loosen undo here without
        # touching apply — a Member could reverse an application they could not apply.
        # Today's behavior is unchanged; the blast radius is not. Whoever resolves
        # #3355 must decide whether this endpoint follows or gets its own predicate.
        role = _membership_role(request, cast("Any", application.project_id))
        if not role_can_undo_batch_operation(role):
            raise PermissionDenied("You need at least Project Manager role to undo a template.")
        if application.status != TemplateApplicationStatus.SUCCESS:
            raise ValidationError(
                {
                    "detail": f"Only a completed application can be undone (this one is "
                    f"{application.status})."
                }
            )
        summary = undo_template_application(application, undone_by=request.user)
        application.refresh_from_db()
        data: dict[str, Any] = self.get_serializer(application).data
        data["undo"] = summary
        return Response(data, status=status.HTTP_200_OK)
