"""DRF serializers for the resources app."""

from __future__ import annotations

from collections.abc import Mapping
from decimal import Decimal
from typing import TYPE_CHECKING, Any

from django.core.exceptions import ValidationError as DjangoValidationError
from django.core.validators import validate_email
from django.db.models import Q
from django.utils import timezone
from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers
from rest_framework.exceptions import ErrorDetail

from trueppm_api.apps.access.models import Role
from trueppm_api.apps.access.permissions import _membership_role
from trueppm_api.apps.projects.models import ApiToken, TaskStatus
from trueppm_api.apps.resources.allocation_views import CeilingCheckSerializer
from trueppm_api.apps.resources.capacity import (
    BaselineAccess,
    EffectiveCapacity,
    baseline_access,
    max_units_source_field,
)
from trueppm_api.apps.resources.models import (
    ProjectResource,
    Resource,
    ResourceKind,
    ResourceSkill,
    ResourceTaskKind,
    Skill,
    TaskResource,
    TaskSkillRequirement,
)
from trueppm_api.apps.resources.profile import (
    ReviewLimitSerializer,
    linkable_agents,
    review_limit,
)
from trueppm_api.apps.resources.profile_rules import (
    MAX_TASK_KINDS,
    NON_HUMAN_KINDS,
    PROFILE_FIELD_KINDS,
    override_error,
    profile_errors,
    task_kind_errors,
    task_kind_key,
)
from trueppm_api.apps.resources.services import (
    MAX_ASSIGNMENT_UNITS,
    MIN_ASSIGNMENT_UNITS,
    always_on_calendar,
)
from trueppm_api.apps.workspace.permissions import is_workspace_admin
from trueppm_api.core.schema_fields import DECIMAL_STRING_SCHEMA

if TYPE_CHECKING:
    from django.db.models import QuerySet


def _active_resource_field() -> serializers.PrimaryKeyRelatedField[Resource]:
    """A writable ``resource`` FK that refuses a deactivated resource (#3572).

    The read side of deactivation is ``ResourceScopedManager.active()``; this is
    its write-side counterpart, and without it the two halves disagree in a way
    the roster cascade made newly reachable.

    Two distinct problems, only one of which the database catches. Deactivation
    now leaves ``ProjectResource`` rows soft-deleted rather than absent, and
    ``uniq_project_resource_project_resource`` is unconditional, so a POST
    re-adding a deactivated person to a roster collides with a row the caller's
    own ``.active()`` read cannot show them. DRF's auto-generated
    ``UniqueTogetherValidator`` resolves through the still-unfiltered
    ``_default_manager``, so that lands as a 400 rather than a 500 — but a
    "must make a unique set" complaint about an invisible row is not a usable
    answer. **Nothing at all** catches the other two: an assignment or a skill
    tag written onto a deactivated resource persists happily and is then
    invisible to every read, including its own author's.

    Refusing the resource outright is both the correct semantics (a deactivated
    person is off the team) and the narrower fix — one error, on the field that
    is actually wrong.

    Restoring the resource is what makes these writes available again.
    """
    return serializers.PrimaryKeyRelatedField(queryset=Resource.objects.filter(is_deleted=False))


def _reinterpreted_overrides(resource: Resource) -> QuerySet[ProjectResource]:
    """Roster overrides that read differently for a person and a non-human (not 0 or 1)."""
    return ProjectResource.objects.filter(resource=resource, units_override__isnull=False).exclude(
        units_override__in=[Decimal("0"), Decimal("1")]
    )


def _present_or_returning() -> Q:
    """Roster rows that are live, or that restoring a deactivated resource brings back.

    Without the second half, deactivate, change the kind, restore would revive bookings
    and overrides that were never checked.
    """
    return Q(is_deleted=False) | Q(deactivated_with_resource=True)


def _current_work(resource: Resource) -> tuple[int, int]:
    """Bookings that have not ended and assignments on unfinished tasks, as two counts.

    Finished history is left out on purpose: nobody can remove it, so counting it would
    make the kind permanent. Work in a deleted project is left out for the same reason.
    Counts only, because the caller may not be able to see every project behind them.
    """
    bookings = (
        ProjectResource.objects.filter(
            _present_or_returning(),
            resource=resource,
            project__is_deleted=False,
            share_pct__isnull=False,
        )
        .exclude(share_end__lt=timezone.localdate())
        .count()
    )
    assignments = (
        TaskResource.objects.filter(
            resource=resource, task__is_deleted=False, task__project__is_deleted=False
        )
        .exclude(task__status=TaskStatus.COMPLETE)
        .count()
    )
    return bookings, assignments


class SkillSerializer(serializers.ModelSerializer[Skill]):
    """Read/write serializer for the org-level skill catalog.

    Normalises name to lower-case + stripped on write to prevent duplicate
    entries ("React" vs "react"). Returns the existing row (not a 201) when
    the normalized_name already exists — the status code, not the body,
    distinguishes the two (200 vs 201).
    """

    # This docstring is published verbatim as the ``Skill`` component description in
    # docs/api/openapi.json, so it stays client-facing: ``created`` below is a
    # server-side attribute an API consumer can never observe.

    #: Whether the last ``create()`` inserted (True) or de-duplicated (False).
    #: The flag has to travel out of ``create()`` because it cannot be recovered
    #: from the saved row afterwards: an inserted skill and a de-dup hit are
    #: indistinguishable by inspection (#3573 — the caller used to probe
    #: ``server_version=0``, which ``VersionedModel.save`` never leaves behind).
    #: Only meaningful after a ``save()`` that went through ``create()``: bound with
    #: an ``instance``, ``save()`` takes the ``update()`` branch and this keeps the
    #: ``False`` default, which would read as a de-dup hit.
    created: bool = False

    class Meta:
        model = Skill
        fields = ["id", "server_version", "name", "normalized_name", "category"]
        read_only_fields = ["id", "server_version", "normalized_name"]

    def validate_name(self, value: str) -> str:
        return value.strip()

    def create(self, validated_data: dict[str, str]) -> Skill:
        normalized = validated_data["name"].casefold()
        validated_data["normalized_name"] = normalized
        skill, created = Skill.objects.get_or_create(
            normalized_name=normalized,
            defaults={
                "name": validated_data["name"],
                "category": validated_data.get("category", ""),
            },
        )
        self.created = created
        return skill


class ResourceSkillSerializer(serializers.ModelSerializer[ResourceSkill]):
    """Read/write serializer for skill tags on a resource."""

    resource = _active_resource_field()
    skill_name = serializers.CharField(source="skill.name", read_only=True)

    class Meta:
        model = ResourceSkill
        fields = ["id", "server_version", "resource", "skill", "skill_name", "proficiency"]
        read_only_fields = ["id", "server_version", "skill_name"]


class _BlankableEmailField(serializers.CharField):
    """Optional email field whose OpenAPI schema is a plain string.

    ``Resource.email`` is ``EmailField(blank=True)``: an un-emailed resource
    serializes as ``""``, which is not a valid ``email``-format value and fails
    response-schema conformance (#2127). A stock ``EmailField`` carries an
    ``EmailValidator`` that drf-spectacular reads to stamp ``format: email`` on
    the schema (via ``_insert_field_validators``), so subclassing it — or
    overriding the schema — cannot drop the format. This is a ``CharField`` (no
    validator to enrich from) that instead validates the address inline for
    non-blank input, so real emails are still rejected when malformed while a
    blank value stays a conformant plain string.
    """

    def __init__(self, **kwargs: Any) -> None:
        kwargs.setdefault("max_length", 254)
        super().__init__(**kwargs)

    def to_internal_value(self, data: Any) -> str:
        value: str = super().to_internal_value(data)
        if value:
            try:
                validate_email(value)
            except DjangoValidationError as exc:
                raise serializers.ValidationError("Enter a valid email address.") from exc
        return value


class MissingSkillSerializer(serializers.Serializer[dict[str, Any]]):
    """One unmet task skill requirement in ``GET /resources/?task=`` (documentation only)."""

    skill_id = serializers.UUIDField()
    skill_name = serializers.CharField()
    # Wire name is fixed by #3588; it shadows ``Field.required: bool`` for mypy only.
    required = serializers.IntegerField(help_text="Minimum proficiency the task requires.")  # type: ignore[assignment]
    required_label = serializers.CharField()
    actual = serializers.IntegerField(help_text="The resource's proficiency; 0 when not tagged.")
    actual_label = serializers.CharField()


class _ReviewerField(serializers.PrimaryKeyRelatedField[Resource]):
    """The reviewing resource: an active one, or the one already stored.

    Keeping the stored one valid lets a client send back what it read after the reviewer
    was deactivated. That it is a person is checked in ``ResourceSerializer.validate``,
    which can answer with a code.
    """

    def get_queryset(self) -> Any:
        stored = getattr(getattr(self.parent, "instance", None), "reviewer_id", None)
        return Resource.objects.filter(Q(is_deleted=False) | Q(pk=stored))


class _AgentField(serializers.PrimaryKeyRelatedField[ApiToken]):
    """A live agent from the Agents page, or the one already stored."""

    def get_queryset(self) -> Any:
        return linkable_agents(getattr(getattr(self.parent, "instance", None), "agent_id", None))


class ResourceTaskKindSerializer(serializers.ModelSerializer[ResourceTaskKind]):
    """One kind of task a non-human resource does, with its own throughput.

    A null `throughput` or `review_minutes_per_unit` means the resource's own figure
    applies. `review` is the verdict for a day spent only on this kind of task, and its
    inputs are the figures that applied.
    """

    review = serializers.SerializerMethodField(
        help_text=(
            "The review verdict for this kind of task, from its own figures where it has "
            "them and the resource's where it does not. The review hours are the "
            "resource's whole day, so two kinds' rates do not add up."
        )
    )

    class Meta:
        model = ResourceTaskKind
        fields = ["name", "throughput", "review_minutes_per_unit", "review"]

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        """Require the name on a PATCH as well.

        DRF skips every missing field below a partial serializer, but a row is never
        patched: the list replaces the stored one, so each row has to be whole.
        """
        if "name" not in attrs:
            raise serializers.ValidationError(
                {"name": self.fields["name"].error_messages["required"]}
            )
        return attrs

    @extend_schema_field(ReviewLimitSerializer(allow_null=True))
    def get_review(self, obj: ResourceTaskKind) -> dict[str, Any] | None:
        return review_limit(obj.resource, obj)


class ResourceSerializer(serializers.ModelSerializer[Resource]):
    """Read/write serializer for named resources (people, AI agents, machines, crews).

    ``resource_kind`` decides which profile fields apply. A person carries none of them;
    the others carry ``throughput``, ``concurrency`` and the review figures, are linked to
    no account and have no rate. ``concurrency`` is ``max_units`` read as a whole number of
    tasks, so writing either sets the same value.

    calendar is optional — when null the resource inherits the project's calendar
    for utilization calculations. skills is read-only nested; writes use
    /api/v1/resource-skills/ directly (ADR-0033, mirrors the assignments pattern).
    is_me is a request-scoped boolean — true when the resource is linked to the
    current user (``Resource.user``; an unlinked resource is never "me", email is
    not identity).
    Drives the "My tasks" Board filter (#198) without leaking other users' IDs.

    Email exposure is gated on the workspace ADMIN role (#891, mirrors #815's
    UserSearchView fix; raised from org-admin in #3569): the resource catalog is
    readable by any authenticated user, so echoing ``email`` on every row let a
    single low-privilege account paginate the catalog to harvest the whole org's
    email list. ``to_representation`` strips ``email`` for every caller below
    workspace ADMIN, while still letting the caller see their own email (is_me) so
    self-view is unaffected. ``validate`` mirrors the same floor on the write side
    (#3625): setting ``email`` below workspace ADMIN is rejected outright, closing
    the asymmetry where a fresh account could overwrite an address it could not
    read back.
    """

    skills = ResourceSkillSerializer(many=True, read_only=True)
    is_me = serializers.SerializerMethodField()
    # ``Resource.email`` is ``EmailField(blank=True)``: an un-emailed resource
    # serializes as ``""``, which is not a valid ``email``-format string and fails
    # response-schema conformance (#2127). Advertise a plain string schema (the
    # write-side ``EmailField`` still validates real input) so a blank email is a
    # valid response (see _BlankableEmailField for why a stock EmailField cannot
    # drop the format).
    email = _BlankableEmailField(required=False, allow_blank=True)
    # ``?task=`` annotation, attached by ``ResourceViewSet.list`` to the serialized dict
    # (never by this serializer), so drf-spectacular cannot see it unless it is declared
    # here (#3588). ``required=False`` makes DRF skip them on every other row and keeps
    # them out of the schema's ``required`` list; they are present only when ``?task=`` is
    # passed and the caller is a member of the task's project (#3571). Declared on the
    # base serializer, not a subclass, so the shipped ``Resource`` / ``PaginatedResourceList``
    # component names (which SDKs generate types from) do not change.
    skill_fit = serializers.ChoiceField(
        choices=["exact", "partial", "missing"],
        required=False,
        read_only=True,
        help_text="Only with ?task=: how well the resource's skills meet the task's requirements.",
    )
    missing_skills = MissingSkillSerializer(many=True, required=False, read_only=True)
    # Hourly cost rate in the workspace currency (ADR-1324, #754). Read-only here: the
    # one write path is ``POST /resources/{id}/rate/``, whose dry-run preview and save
    # share one computation. A salary proxy — present only for a workspace ADMIN+ or
    # Rate editor caller (to_representation); there is deliberately no ``is_me``
    # carve-out.
    cost_rate = serializers.DecimalField(
        max_digits=12,
        decimal_places=2,
        read_only=True,
        allow_null=True,
        required=False,
        help_text=(
            "Hourly cost in the workspace currency, or null when unrated. Present only "
            "for workspace Admins and Rate editors (ADR-1462); set it with "
            "POST /resources/{id}/rate/."
        ),
    )

    # The account this resource represents (#5237): the sole identity test behind
    # ``is_me`` and "My tasks" (#3665). Read-only — the one write path is
    # ``POST/DELETE /resources/{id}/link-user/``, which carries the workspace-ADMIN gate,
    # the one-resource-per-user refusal and the audit row. A raw id, not a nested user,
    # so rendering it costs no join on any list that embeds this serializer. Present
    # only for a workspace ADMIN (to_representation): which account sits behind which
    # resource is identity mapping, held to the same floor as ``email``.
    user = serializers.IntegerField(
        source="user_id",
        read_only=True,
        allow_null=True,
        required=False,
        help_text=(
            "Integer id of the linked user account, or null when unlinked. Present only "
            "for workspace Admins; set it with POST /resources/{id}/link-user/."
        ),
    )

    concurrency = serializers.IntegerField(
        min_value=1,
        max_value=99,
        required=False,
        allow_null=True,
        help_text=(
            "Tasks a non-human resource holds at once. The same stored value as "
            "`max_units` (3 is `3.00`). Null for a person."
        ),
    )
    reviewer = _ReviewerField(
        required=False,
        allow_null=True,
        help_text=(
            "The person whose hours review the output. Present only for workspace Admins "
            "and for the reviewer."
        ),
    )
    reviewer_name = serializers.CharField(
        source="reviewer.name",
        read_only=True,
        required=False,
        allow_null=True,
        default=None,
        help_text="Present to the same readers as `reviewer`.",
    )
    agent = _AgentField(
        required=False,
        allow_null=True,
        help_text=(
            "The agent on the Agents page this resource stands for (`ai_agent` only). "
            "Present only for a workspace Admin in a signed-in session. Grants nothing."
        ),
    )
    agent_name = serializers.CharField(
        source="agent.name",
        read_only=True,
        required=False,
        allow_null=True,
        default=None,
        help_text="Present to the same readers as `agent`.",
    )
    calendar_preset = serializers.ChoiceField(
        choices=["always_on"],
        required=False,
        write_only=True,
        help_text=(
            "Sets `calendar` without its id. `always_on`: a shared calendar with seven "
            "working days a week and no exceptions, created the first time it is asked "
            "for. Not with a `calendar`."
        ),
    )
    review = serializers.SerializerMethodField(
        help_text="The review verdict and effective rate. Null for a person."
    )
    # mypy checks a ``many=True`` call against ``Serializer``, which has no ``max_length``.
    task_kinds = ResourceTaskKindSerializer(  # type: ignore[call-arg]
        many=True,
        required=False,
        max_length=MAX_TASK_KINDS,
        help_text=(
            f"Kinds of task this resource does at its own pace, {MAX_TASK_KINDS} at most. "
            "`throughput` covers any kind not listed. Sending the list replaces it; leaving "
            "it out changes nothing. Names are unique, ignoring case. Empty for a person."
        ),
    )

    class Meta:
        model = Resource
        fields = [
            "id",
            "server_version",
            "name",
            "email",
            "job_role",
            "employee_id",
            "calendar",
            "calendar_preset",
            "max_units",
            "resource_kind",
            "throughput",
            "concurrency",
            "review_hours_per_day",
            "review_minutes_per_unit",
            "reviewer",
            "reviewer_name",
            "agent",
            "agent_name",
            "usage_ceiling",
            "usage_ceiling_unit",
            "review",
            "task_kinds",
            "cost_rate",
            "user",
            "skills",
            "is_me",
            "skill_fit",
            "missing_skills",
            # Deactivated state (#5158): only ``?include_deleted=true`` lists such rows.
            "is_deleted",
        ]
        read_only_fields = [
            "id",
            "server_version",
            "skills",
            "is_me",
            "cost_rate",
            "user",
            "skill_fit",
            "missing_skills",
            "is_deleted",
        ]

    def get_is_me(self, obj: Resource) -> bool:
        request = self.context.get("request")
        if request is None or not request.user.is_authenticated:
            return False
        # ``user_id`` is the sole identity test. Email is a mutable string, so an
        # unlinked resource (``user`` null) is never "me" even when its email matches.
        return obj.user_id is not None and obj.user_id == request.user.pk

    @extend_schema_field(ReviewLimitSerializer(allow_null=True))
    def get_review(self, obj: Resource) -> dict[str, Any] | None:
        return review_limit(obj)

    def _caller_is_token(self) -> bool:
        return isinstance(getattr(self.context.get("request"), "auth", None), ApiToken)

    def _caller_is_rate_editor(self) -> bool:
        """True when the caller holds the Rate editor grant in a session (ADR-1462)."""
        from trueppm_api.apps.workspace.permissions import is_rate_editor

        request = self.context.get("request")
        return request is not None and is_rate_editor(request)

    def _caller_is_workspace_admin(self) -> bool:
        """Return True if the requesting user holds workspace ADMIN or above.

        Mirrors :class:`~trueppm_api.apps.workspace.permissions.IsWorkspaceAdminStrict`,
        the gate on this viewset's sibling actions, via the shared
        :func:`~trueppm_api.apps.workspace.permissions.is_workspace_admin`. Used to
        gate email exposure in ``to_representation`` (#891).

        **Raised from the org-admin derivation in #3569.** This used to ask
        ``IsOrgAdmin``'s question — ADMIN+ on at least one project — which any
        authenticated account satisfies after a single ``POST /projects/``, since
        nothing gates project creation and the creator is made Owner. That made the
        #891 org-wide email-harvest control decorative: two requests bought every
        address in the catalog. ``WorkspaceMembership`` is a **stored** grant, handed
        out only by an existing workspace admin or by SSO provisioning, so it is not
        reachable that way. Self-view is unaffected — ``to_representation``
        short-circuits on ``is_me`` before reaching this check, so a contributor
        still sees their own address.

        The result is memoized on the serializer instance: the role is request-scoped
        and constant across rows, so a list serialization must not re-derive it per
        row (N+1, #perf). The cache lives for the lifetime of one serializer instance
        (one request).
        """
        cached: bool | None = getattr(self, "_workspace_admin_cache", None)
        if cached is not None:
            return cached
        request = self.context.get("request")
        result = is_workspace_admin(getattr(request, "user", None))
        self._workspace_admin_cache = result
        return result

    def to_representation(self, instance: Resource) -> dict[str, object]:
        """Strip ``email`` below workspace ADMIN to prevent org-wide harvest (#891).

        The catalog is readable by any authenticated user; only a workspace admin
        (#3569 — previously any org admin) and the resource's own user (self-view)
        should see email. For everyone else the field is dropped from the payload
        entirely rather than nulled, so it cannot be reconstructed.

        Self-rows (``is_me``) short-circuit before the role check, so a contributor
        viewing their own row still sees their own address and never pays for the
        check (#perf); the role is otherwise memoized across rows.
        """
        data = super().to_representation(instance)
        # ``cost_rate`` (ADR-1324 §4, leak paths L1/L2): workspace ADMIN only, and no
        # self-view exception — a rate is the organisation's cost of a person, not
        # the person's own data, and a stored workspace role is the only principal
        # that is not self-grantable (#3569). Nested ``resource_detail`` on the roster
        # serializer inherits this because it reuses this class with the same context.
        # ADR-1462: a Rate editor grant holder also reads it, in a signed-in session.
        if "cost_rate" in data and not (
            self._caller_is_workspace_admin() or self._caller_is_rate_editor()
        ):
            data.pop("cost_rate")
        # ``user`` (#5237): workspace ADMIN only, no self-view carve-out — the caller's
        # own link is already answered by ``is_me``.
        if "user" in data and not self._caller_is_workspace_admin():
            data.pop("user")
        # Who reviews whose output is a fact about a person, and the catalog is open to any
        # account: workspace ADMIN, plus the reviewer, who may see that they are named.
        if "reviewer" in data and not self._may_read_reviewer(instance):
            data.pop("reviewer")
            data.pop("reviewer_name", None)
        # The Agents page shows a caller only the agents it may see and refuses tokens.
        # A workspace admin in a session sees every agent there, so this is no wider.
        if "agent" in data and (self._caller_is_token() or not self._caller_is_workspace_admin()):
            data.pop("agent")
            data.pop("agent_name", None)
        # ``employee_id`` is HR data like ``email``: same read floor, same self-view carve-out.
        if "email" not in data and "employee_id" not in data:
            return data
        if data.get("is_me") or self._caller_is_workspace_admin():
            return data
        data.pop("email", None)
        data.pop("employee_id", None)
        return data

    def _may_read_reviewer(self, instance: Resource) -> bool:
        if instance.reviewer_id is not None and instance.reviewer is not None:
            user_id = getattr(getattr(self.context.get("request"), "user", None), "pk", None)
            if user_id is not None and instance.reviewer.user_id == user_id:
                return True
        return self._caller_is_workspace_admin()

    def validate_task_kinds(self, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Judge the rows against each other, answering on the row that is wrong."""
        problems = task_kind_errors(rows)
        if problems:
            # Keyed by position, as DRF answers for a row that fails on its own.
            raise serializers.ValidationError(
                {
                    str(i): {name: [ErrorDetail(error.message, error.code)]}
                    for i, (name, error) in problems.items()
                }
            )
        return rows

    def _validate_profile(self, attrs: dict[str, Any]) -> None:
        """Hold the kind and its profile consistent, on the values the row would end with.

        Judged on the merged row, so a kind change that leaves the other kind's fields
        behind is refused rather than cleared: dropping a stored figure nobody mentioned
        would be silent data loss. The client sends null for each field to give up.
        """
        stored = self.instance if isinstance(self.instance, Resource) else None
        kind = attrs.get(
            "resource_kind", stored.resource_kind if stored else ResourceKind.PERSON.value
        )
        non_human = kind in NON_HUMAN_KINDS
        errors: dict[str, ErrorDetail] = {}

        self._merge_concurrency(attrs, non_human, errors)

        default_units = Decimal("1.00")
        crossed = stored is not None and non_human != (stored.resource_kind in NON_HUMAN_KINDS)
        if (
            stored is not None
            and crossed
            and "max_units" not in attrs
            and stored.max_units != default_units
        ):
            # The same number changes meaning: 3 tasks at once would become 300% of
            # full time.
            field = "concurrency" if non_human else "max_units"
            errors.setdefault(
                field,
                ErrorDetail(
                    f"Changing the kind changes what {stored.max_units} means. Send {field}.",
                    code="capacity_not_restated",
                ),
            )
        else:
            merged = {
                name: attrs.get(name, getattr(stored, name) if stored else None)
                for name in PROFILE_FIELD_KINDS
            }
            merged["task_kinds"] = attrs.get(
                "task_kinds", stored.task_kinds.all() if stored else None
            )
            units = attrs.get("max_units", stored.max_units if stored else default_units)
            for name, error in profile_errors(kind, merged, Decimal(units)).items():
                errors.setdefault(name, ErrorDetail(error.message, error.code))

        if stored is not None and crossed and non_human:
            if stored.user_id is not None:
                errors["resource_kind"] = ErrorDetail(
                    "This resource is linked to a user account. Unlink it first.",
                    code="resource_linked_to_user",
                )
            elif stored.cost_rate is not None:
                errors["resource_kind"] = ErrorDetail(
                    "This resource has an hourly rate, and only people are costed. "
                    "Clear the rate first.",
                    code="resource_has_rate",
                )
            elif stored.reviews.exists():
                errors["resource_kind"] = ErrorDetail(
                    "This person is the named reviewer of another resource. Change that first.",
                    code="resource_is_reviewer",
                )

        if stored is not None and crossed and "resource_kind" not in errors:
            refusal = self._roster_override_refusal(stored, kind) or self._current_work_refusal(
                stored
            )
            if refusal is not None:
                errors["resource_kind"] = refusal

        if "reviewer" not in errors:
            refusal = self._reviewer_refusal(attrs.get("reviewer"), stored)
            if refusal is not None:
                errors["reviewer"] = refusal
        if "agent" in attrs and self._caller_is_token():
            errors["agent"] = ErrorDetail(
                "An API token cannot set a resource's agent. Sign in to change it.",
                code="agent_requires_session",
            )
        if errors:
            raise serializers.ValidationError(errors)

    @staticmethod
    def _merge_concurrency(
        attrs: dict[str, Any], non_human: bool, errors: dict[str, ErrorDetail]
    ) -> None:
        """Fold ``concurrency`` into ``max_units``, its only storage."""
        sent = "concurrency" in attrs
        concurrency = attrs.pop("concurrency", None)
        if concurrency is not None and not non_human:
            errors["concurrency"] = ErrorDetail(
                "This field does not apply to the kind Person. Send null to clear it.",
                code="field_not_for_kind",
            )
        elif sent and concurrency is None and non_human:
            errors["concurrency"] = ErrorDetail(
                "A non-human resource needs the number of tasks it holds at once.",
                code="concurrency_required",
            )
        elif concurrency is not None:
            if attrs.get("max_units", concurrency) != concurrency:
                errors["concurrency"] = ErrorDetail(
                    "concurrency and max_units are the same value. Send one of them.",
                    code="concurrency_conflict",
                )
            attrs["max_units"] = Decimal(concurrency)

    @staticmethod
    def _reviewer_refusal(reviewer: Resource | None, stored: Resource | None) -> ErrorDetail | None:
        """Why this resource may not name ``reviewer``, or None."""
        if reviewer is None:
            return None
        if stored is not None and reviewer.pk == stored.pk:
            # The row below still reads as a person while this write changes its kind.
            return ErrorDetail("A resource cannot review itself.", code="reviewer_not_a_person")
        # Locked and re-read: the reviewer's own kind may be changing right now, and no
        # database constraint can compare two rows.
        locked = Resource.objects.select_for_update().get(pk=reviewer.pk)
        if locked.resource_kind != ResourceKind.PERSON:
            return ErrorDetail("The reviewer must be a person.", code="reviewer_not_a_person")
        return None

    @staticmethod
    def _roster_override_refusal(stored: Resource, kind: str) -> ErrorDetail | None:
        """Refuse a kind change that would reinterpret a roster override still in force.

        Same rule as ``max_units``: 50% of a person is not half a task, and 2 tasks at
        once is not 200% of one. 0 and 1 read the same on either side.
        """
        # Locks the row so a concurrent roster write cannot add an override unseen.
        Resource.objects.select_for_update().get(pk=stored.pk)
        row = _reinterpreted_overrides(stored).filter(_present_or_returning()).first()
        if row is None or row.units_override is None:
            return None
        error = override_error(kind, row.units_override)
        return ErrorDetail(
            f"A project roster holds {row.units_override} for this resource, which would "
            "change meaning. "
            + ("Restore the resource, then clear" if stored.is_deleted else "Clear")
            + " or change that project's override first.",
            code=error.code if error else "capacity_not_restated",
        )

    @staticmethod
    def _current_work_refusal(stored: Resource) -> ErrorDetail | None:
        """Refuse a kind change that would reinterpret work already planned.

        A 60% booking is a share of a person's week but 0.6 of one task at once, so the
        same row would silently mean something else. Runs after the row lock taken in
        :meth:`_roster_override_refusal`; writers of bookings and assignments hold the row
        too (:func:`~trueppm_api.apps.resources.services.hold_resources`), so one that
        started first is counted here.
        """
        bookings, assignments = _current_work(stored)
        found = [
            f"{count} {noun}{'' if count == 1 else 's'}"
            for count, noun in (
                (bookings, "current booking"),
                (assignments, "assignment"),
            )
            if count
        ]
        if not found:
            return None
        where = " on unfinished tasks" if assignments else ""
        return ErrorDetail(
            f"This resource has {' and '.join(found)}{where}, which would change meaning. "
            + (
                "Restore the resource, then remove them."
                if stored.is_deleted
                else "Remove them first."
            ),
            code="resource_has_current_work",
        )

    @staticmethod
    def _resolve_calendar_preset(validated_data: dict[str, Any]) -> None:
        """Swap the preset for its calendar.

        On save and not in ``validate``: the preview validates the same body and must
        write nothing.
        """
        if validated_data.pop("calendar_preset", None) is not None:
            validated_data["calendar"] = always_on_calendar()

    def create(self, validated_data: dict[str, Any]) -> Resource:
        self._resolve_calendar_preset(validated_data)
        task_kinds = validated_data.pop("task_kinds", [])
        created = super().create(validated_data)
        self._replace_task_kinds(created, task_kinds)
        return created

    def update(self, instance: Resource, validated_data: dict[str, Any]) -> Resource:
        self._resolve_calendar_preset(validated_data)
        was_non_human = instance.resource_kind in NON_HUMAN_KINDS
        task_kinds = validated_data.pop("task_kinds", None)
        updated = super().update(instance, validated_data)
        if task_kinds is not None:
            self._replace_task_kinds(updated, task_kinds)
        if was_non_human != (updated.resource_kind in NON_HUMAN_KINDS):
            # A removed roster row cannot be edited, so it must not block the change. A
            # later booking revives it, so its old override may not survive either.
            for row in _reinterpreted_overrides(updated).filter(is_deleted=True):
                row.units_override = None
                row.save(update_fields=["units_override", "server_version"])
        return updated

    @staticmethod
    def _replace_task_kinds(resource: Resource, rows: list[dict[str, Any]]) -> None:
        """Make the stored kinds of task exactly ``rows``.

        Matched by name, so a kind that stays keeps its row and its version. The view
        holds the resource's row lock on an update, so two lists cannot interleave.
        """
        stored = {row.normalized_name: row for row in resource.task_kinds.all()}
        for row in rows:
            kind = stored.pop(task_kind_key(row["name"]), None) or ResourceTaskKind(
                resource=resource
            )
            kind.name = row["name"]
            kind.throughput = row.get("throughput")
            kind.review_minutes_per_unit = row.get("review_minutes_per_unit")
            kind.save()
        for left_out in stored.values():
            left_out.delete()

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        """Reject writing ``email`` below workspace ADMIN (#3625).

        #3569 raised *reading* ``email`` to the stored workspace ADMIN role (see
        ``to_representation`` above), but left *writing* it on ``IsOrgAdmin`` —
        ``ResourceViewSet.get_permissions`` falls through to that for
        create/update, and the org-admin derivation is self-grantable: project
        creation is ungated and ``perform_create`` makes the caller Owner. That let
        a fresh account overwrite any catalog row's email in two requests while
        being unable to read the value it replaced — silent corruption of a value
        that HR data and cost pricing still read.

        Reuses ``_caller_is_workspace_admin`` — the same check ``to_representation``
        gates on — so the read and write floors for this field cannot drift apart
        again. Deliberately no ``is_me`` carve-out here (unlike the read side):
        exempting a caller's own address would let a writer below ADMIN set it.
        """
        # A read-only field is silently ignored by DRF; for a rate that would read as
        # a saved change. Refuse it and name the endpoint that does write it.
        initial = getattr(self, "initial_data", None)
        if isinstance(initial, Mapping) and "cost_rate" in initial:
            raise serializers.ValidationError(
                {"cost_rate": "Set a resource's rate with POST /api/v1/resources/{id}/rate/."}
            )
        # Same for the account link (#5237), whose write path also carries the audit
        # row and the one-resource-per-user refusal. Only a *change* is refused, so a
        # GET-then-PUT round trip that echoes the current ``user`` still saves.
        if isinstance(initial, Mapping) and "user" in initial:
            current = self.instance.user_id if isinstance(self.instance, Resource) else None
            if initial["user"] != current:
                raise serializers.ValidationError(
                    {"user": "Link a resource with POST /api/v1/resources/{id}/link-user/."}
                )
        if "email" in attrs and not self._caller_is_workspace_admin():
            raise serializers.ValidationError(
                {"email": "Only a workspace admin may set a resource's email address."}
            )
        if "employee_id" in attrs and not self._caller_is_workspace_admin():
            raise serializers.ValidationError(
                {"employee_id": "Only a workspace admin may set a resource's employee ID."}
            )
        if "calendar_preset" in attrs and attrs.get("calendar") is not None:
            raise serializers.ValidationError(
                {
                    "calendar_preset": ErrorDetail(
                        "Send calendar or calendar_preset, not both.", code="calendar_conflict"
                    )
                }
            )
        self._validate_profile(attrs)
        return attrs


_OVERAGE_FIELDS = (
    "overage_reason",
    "overage_week",
    "overage_accepted_by",
    "overage_accepted_at",
)


class ResourcePreviewSerializer(ResourceSerializer):
    """The create body, checked before anything is saved.

    A subclass so that the preview refuses exactly what the create refuses. The name is
    the one exception: the form asks while it is still being typed.
    """

    name = serializers.CharField(required=False, allow_blank=True, max_length=255)


class TaskKindReviewSerializer(serializers.Serializer[dict[str, Any]]):
    """One kind of task in a preview: its name as sent, and its verdict."""

    name = serializers.CharField()
    review = ReviewLimitSerializer(allow_null=True)


class ResourcePreviewResultSerializer(serializers.Serializer[dict[str, Any]]):
    """What the server would say about a resource that is not saved."""

    resource_kind = serializers.ChoiceField(choices=ResourceKind.choices)
    review = ReviewLimitSerializer(
        allow_null=True,
        help_text="As `review` would read after the save. Null for a person.",
    )
    task_kinds = TaskKindReviewSerializer(
        many=True, help_text="One verdict for each kind of task sent, in the order sent."
    )


class ProjectResourceSerializer(serializers.ModelSerializer[ProjectResource]):
    """Read/write serializer for project roster membership.

    resource_detail is read-only expanded; writes use the resource UUID FK.
    effective_max_units is computed as of today: units_override if set, else
    resource.max_units, capped by the member's workspace availability baseline for a
    reader who may see it (Scheduler and above, and the person themselves).
    """

    resource = _active_resource_field()
    resource_detail = ResourceSerializer(source="resource", read_only=True)
    effective_max_units = serializers.SerializerMethodField()
    effective_max_units_source = serializers.SerializerMethodField(
        help_text=max_units_source_field().help_text
    )

    class Meta:
        model = ProjectResource
        fields = [
            "id",
            "server_version",
            "project",
            "resource",
            "resource_detail",
            "role_title",
            "units_override",
            "effective_max_units",
            "effective_max_units_source",
            "notes",
            "engaged_from",
            "engaged_to",
            "availability_percent",
            "ramp_state",
            "share_pct",
            "share_start",
            "share_end",
            "overage_reason",
            "overage_week",
            "overage_accepted_by",
            "overage_accepted_at",
        ]
        # The booking and its accepted overage are read-only here: a write through this
        # serializer would skip the ceiling check that ``POST /allocations/`` runs.
        read_only_fields = [
            "id",
            "server_version",
            "resource_detail",
            "effective_max_units",
            "effective_max_units_source",
            "share_pct",
            "share_start",
            "share_end",
            "overage_reason",
            "overage_week",
            "overage_accepted_by",
            "overage_accepted_at",
        ]

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # #1711 BOLA guard: the writable ``project`` FK must not relocate an
        # existing roster row to another project. ``perform_update`` enforces the
        # SCHEDULER+ floor only against the row's *current* project, so without
        # this a Scheduler on project A could PATCH ``project`` to a project B
        # they cannot manage (a cross-project write-IDOR). A roster row never
        # legitimately changes project — mirrors AcceptanceCriterionSerializer.
        if (
            self.instance is not None
            and "project" in attrs
            and attrs["project"].pk != self.instance.project_id
        ):
            raise serializers.ValidationError(
                {"project": "A roster entry cannot be moved to another project."}
            )
        # ADR-0190: validate the window against the MERGED values, since a PATCH may
        # send only one bound against a stored other bound. Either bound may be null
        # (open-ended); equal bounds are a valid one-day engagement.
        engaged_from = attrs.get(
            "engaged_from", self.instance.engaged_from if self.instance else None
        )
        engaged_to = attrs.get("engaged_to", self.instance.engaged_to if self.instance else None)
        if engaged_from is not None and engaged_to is not None and engaged_from > engaged_to:
            raise serializers.ValidationError({"engaged_to": "Must be on or after engaged_from."})
        self._validate_override(attrs)
        return attrs

    def _validate_override(self, attrs: dict[str, Any]) -> None:
        """Hold ``units_override`` to whole tasks on a non-human, on the merged row."""
        if "units_override" not in attrs and "resource" not in attrs:
            return
        stored = self.instance if isinstance(self.instance, ProjectResource) else None
        resource = attrs.get("resource", stored.resource if stored else None)
        override = attrs.get("units_override", stored.units_override if stored else None)
        if resource is None or override is None:
            return
        # Locked and re-read: a kind change may be committing right now.
        locked = Resource.objects.select_for_update().get(pk=resource.pk)
        error = override_error(locked.resource_kind, override)
        if error is not None:
            raise serializers.ValidationError(
                {"units_override": ErrorDetail(error.message, error.code)}
            )

    def to_representation(self, instance: ProjectResource) -> dict[str, Any]:
        """Withhold the accepted-overage record below Resource Manager.

        The overage week and the free-text reason describe the person's load
        across *every* project, which a Member or Viewer of this one has no other
        way to read. The booked person always sees their own.
        """
        data = super().to_representation(instance)
        if instance.overage_accepted_at is None:
            return data
        request = self.context.get("request")
        if request is not None:
            role = _membership_role(request, instance.project_id)
            if role is not None and role >= Role.SCHEDULER:
                return data
            if instance.resource.user_id == request.user.pk:
                return data
        for field in _OVERAGE_FIELDS:
            data[field] = "" if field == "overage_reason" else None
        return data

    @extend_schema_field(
        {
            **DECIMAL_STRING_SCHEMA,
            "description": (
                "This resource's capacity on this project as of today: the roster's "
                "units_override when one is set (0 means rostered here with no capacity "
                "here), otherwise the resource's catalog-wide max_units, capped by the "
                "member's workspace availability baseline while that is in effect. "
                "Rendered to two decimal places."
            ),
        }
    )
    def get_effective_max_units(self, obj: ProjectResource) -> str:
        """This resource's capacity on this project as of today.

        The roster's ``units_override`` when one is set — including ``0``, which
        means rostered here and holding no capacity here — otherwise the resource's
        catalog-wide ``max_units``, capped by the member's availability baseline
        while it is in effect (#5113) for a reader who is Scheduler or above on the
        project, or who is that person. Rendered to two decimal places. Every
        per-project capacity read applies the same rule (#3574), each to its own dates.
        """
        return f"{self._capacity(obj).units:.2f}"

    @extend_schema_field(max_units_source_field())
    def get_effective_max_units_source(self, obj: ProjectResource) -> str:
        return self._capacity(obj).source.value

    def _capacity(self, obj: ProjectResource) -> EffectiveCapacity:
        """Today's capacity as this reader may see it; uncapped when there is no request.

        The role is cached on the request, so a page of rows costs one lookup per project.
        """
        request = self.context.get("request")
        access = (
            baseline_access(request, [obj.project_id]) if request is not None else BaselineAccess()
        )
        return obj.capacity_today(with_baseline=access.allows(obj.project_id, obj.resource.user_id))


class TaskSkillRequirementSerializer(serializers.ModelSerializer[TaskSkillRequirement]):
    """Read/write serializer for skill requirements on a task."""

    skill_name = serializers.CharField(source="skill.name", read_only=True)

    class Meta:
        model = TaskSkillRequirement
        fields = ["id", "server_version", "task", "skill", "skill_name", "min_proficiency"]
        read_only_fields = ["id", "server_version", "skill_name"]


class TaskResourceSerializer(serializers.ModelSerializer[TaskResource]):
    """Read/write serializer for task-resource assignments.

    units is a decimal fraction of full capacity (e.g. 0.5 = 50%). Validated
    to the range [0.01, 2.0] so accidental 0 or runaway values are caught early.
    """

    resource = _active_resource_field()
    resource_name = serializers.CharField(source="resource.name", read_only=True)
    resource_kind = serializers.ChoiceField(
        source="resource.resource_kind", choices=ResourceKind.choices, read_only=True
    )
    # No default: a request that leaves it out is told apart from one that sends false.
    accept_overage = serializers.BooleanField(
        write_only=True,
        required=False,
        help_text=(
            "Send it to have the save judged against the person's ceiling. `false`: a save "
            "that breaks a week is refused with a 409. `true`, with a `reason`: it is saved "
            "and the overage is recorded on the task's activity. Left out: the save warns "
            "and goes through."
        ),
    )
    reason = serializers.CharField(
        write_only=True,
        required=False,
        allow_blank=True,
        max_length=500,
        help_text="Why the overage was accepted. Required when `accept_overage` is true.",
    )

    class Meta:
        model = TaskResource
        fields = [
            "id",
            "task",
            "resource",
            "resource_name",
            "resource_kind",
            "units",
            "accept_overage",
            "reason",
        ]
        read_only_fields = ["id", "resource_name", "resource_kind"]

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        if attrs.get("accept_overage") and not attrs.get("reason", "").strip():
            raise serializers.ValidationError({"reason": "Accepting an overage requires a reason."})
        # #1711 BOLA guard: the writable ``task`` FK must not relocate an existing
        # assignment to another task. ``perform_update`` enforces the SCHEDULER+
        # floor only against the assignment's *current* task/project, so without
        # this a Scheduler on project A could PATCH ``task`` to a project-B task
        # they cannot manage (a cross-project write-IDOR). An assignment never
        # legitimately moves tasks — mirrors AcceptanceCriterionSerializer.
        if (
            self.instance is not None
            and "task" in attrs
            and attrs["task"].pk != self.instance.task_id
        ):
            raise serializers.ValidationError(
                {"task": "An assignment cannot be moved to another task."}
            )
        return attrs

    def validate_units(self, value: Decimal) -> Decimal:
        """Enforce that units stay within the valid assignment range.

        0.01 (1%) is the minimum meaningful allocation; 2.0 (200%) is the
        maximum to catch data-entry errors while still allowing overtime.

        The bounds live in ``resources.services`` because a second assignment-write
        path now exists — the inline ``owners`` field on task writes (ADR-0774) — and
        two allocation ranges that could drift apart is exactly the kind of split this
        field was added to avoid.
        """
        if value < MIN_ASSIGNMENT_UNITS or value > MAX_ASSIGNMENT_UNITS:
            raise serializers.ValidationError("units must be between 0.01 and 2.0 (1% to 200%)")
        return value


class TaskResourceUpdateResponseSerializer(TaskResourceSerializer):
    """200 body of an assignment update: the saved assignment, and the ceiling check."""

    # Schema only: the view adds the key when, and only when, the write sent `accept_overage`.
    ceiling_check = CeilingCheckSerializer(required=False)

    class Meta(TaskResourceSerializer.Meta):
        fields = [*TaskResourceSerializer.Meta.fields, "ceiling_check"]


class TaskResourceCreateResponseSerializer(TaskResourceSerializer):
    """201 body of ``POST /task-resources/``: the saved assignment plus soft warnings."""

    ceiling_check = CeilingCheckSerializer(required=False)
    warnings = serializers.ListField(
        child=serializers.DictField(),
        read_only=True,
        help_text=(
            "Soft alerts about the assignment that was saved anyway (ADR-0028, ADR-0033), "
            "never blocks. Empty when there are none. Each entry carries a `code` or "
            "`type` naming the kind (`overallocation`, `skill_mismatch`) and a `detail` "
            "sentence, plus kind-specific keys. `resource_overallocated` carries its "
            "arithmetic: `peak_units` (the highest single-day load) on `peak_date` (null "
            "when only undated tasks load the resource), against `max_units` from "
            "`max_units_source`."
        ),
    )

    class Meta(TaskResourceSerializer.Meta):
        fields = [*TaskResourceSerializer.Meta.fields, "warnings", "ceiling_check"]
        read_only_fields = ["warnings"]


class ResourceAssignmentSerializer(serializers.ModelSerializer[TaskResource]):
    """Read-only projection of one resource's task assignments across all projects.

    Backs the org catalog's "Assignments" panel (#2047, ADR-0499): it answers the
    resource manager's daily question "what is this person working on / are they
    overloaded?". A read-only projection: assignment *writes* go through
    ``TaskResourceSerializer``, or ``bulk_units`` for several at once. It carries the task and
    project *names* (which ``TaskResourceSerializer`` deliberately omits), so the
    action that serves it is gated on ``IsWorkspaceAdminStrict`` rather than the base
    catalog read gate — those names are project-scoped confidential data.

    ADR-0499 chose ``IsOrgAdmin`` for that gate and said it "is what makes this
    safe". It was not: the org-admin derivation is reachable by any account that
    creates a throwaway project, so the gate admitted everyone (#3569). Raised to
    workspace admin; a member who needs only their *own* projects' view reads
    ``/task-resources/?resource=``, which is membership-scoped and unchanged.
    """

    task = serializers.UUIDField(source="task_id", read_only=True)
    task_name = serializers.CharField(source="task.name", read_only=True)
    project = serializers.UUIDField(source="task.project_id", read_only=True)
    project_name = serializers.CharField(source="task.project.name", read_only=True)
    status = serializers.CharField(source="task.status", read_only=True)
    percent_complete = serializers.FloatField(source="task.percent_complete", read_only=True)
    can_edit_units = serializers.SerializerMethodField(
        help_text=(
            "Whether you may change this assignment: you hold the Resource Manager role or "
            "above on its project, and the project is not archived. Reading the list does "
            "not by itself carry that role."
        )
    )

    def get_can_edit_units(self, obj: TaskResource) -> bool:
        return obj.task.project_id in self.context.get("editable_projects", ())

    class Meta:
        model = TaskResource
        fields = [
            "id",
            "task",
            "task_name",
            "project",
            "project_name",
            "status",
            "percent_complete",
            "units",
            "can_edit_units",
        ]
        read_only_fields = fields


class ResourceLinkUserSerializer(serializers.Serializer[dict[str, Any]]):
    """Body for ``POST /resources/{id}/link-user/`` (#5237).

    ``user`` is the stock ``auth.User`` integer PK (TruePPM has no custom user model).
    """

    user = serializers.IntegerField(help_text="Integer id of the user account to link.")


class ResourceRateSerializer(serializers.Serializer[dict[str, Any]]):
    """Body for ``POST /resources/{id}/rate/`` (ADR-1324 §5)."""

    cost_rate = serializers.DecimalField(
        max_digits=12,
        decimal_places=2,
        min_value=Decimal("0"),
        allow_null=True,
        help_text="New hourly rate in the workspace currency; null clears it (unrated).",
    )
    dry_run = serializers.BooleanField(
        default=True,
        help_text=(
            "true (default) previews the re-cost without saving; false saves the rate. "
            "Both return the same shape, computed the same way."
        ),
    )


class ResourceRateProjectSerializer(serializers.Serializer[dict[str, Any]]):
    """How one project's actual cost moves under the new rate."""

    project_id = serializers.UUIDField(read_only=True)
    name = serializers.CharField(read_only=True)
    hours = serializers.DecimalField(max_digits=18, decimal_places=2, read_only=True)
    actual_before = serializers.DecimalField(max_digits=18, decimal_places=2, read_only=True)
    actual_after = serializers.DecimalField(max_digits=18, decimal_places=2, read_only=True)
    delta = serializers.DecimalField(max_digits=18, decimal_places=2, read_only=True)
    cost_computable_before = serializers.BooleanField(read_only=True)
    cost_computable_after = serializers.BooleanField(read_only=True)


class ProjectResourceDeleteResponseSerializer(serializers.Serializer[dict[str, Any]]):
    """200 body of ``DELETE /project-resources/{id}/``."""

    detail = serializers.CharField(read_only=True)
    cascaded_assignment_count = serializers.IntegerField(
        read_only=True,
        help_text="TaskResource rows severed on this project; 0 when none were live.",
    )


class ProjectResourceDeleteAffectedTaskSerializer(serializers.Serializer[dict[str, Any]]):
    """One task still assigned to the resource being removed."""

    id = serializers.UUIDField(read_only=True)
    name = serializers.CharField(read_only=True)


class ProjectResourceDeleteConflictSerializer(serializers.Serializer[dict[str, Any]]):
    """409 body of ``DELETE /project-resources/{id}/`` without ``force=true``."""

    code = serializers.ChoiceField(choices=["roster_has_assignments"], read_only=True)
    detail = serializers.CharField(read_only=True)
    affected_tasks = ProjectResourceDeleteAffectedTaskSerializer(many=True, read_only=True)
    task_names = serializers.ListField(child=serializers.CharField(), read_only=True)
    assignment_count = serializers.IntegerField(read_only=True)


class ResourceRateResponseSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``POST /resources/{id}/rate/`` — identical for preview and save.

    Changing a rate re-costs every past time entry for the resource (one current rate,
    no history). For a workspace admin, ``projects`` lists each project the re-cost
    covers; the field is absent for a Rate editor, who gets only the resource's
    ``total_hours`` and ``total_delta`` (ADR-1462 §5). The preview's numbers equal the
    save's by construction (ADR-1324 §5).
    """

    resource_id = serializers.UUIDField(read_only=True)
    currency = serializers.CharField(read_only=True)
    cost_rate_before = serializers.DecimalField(
        max_digits=12, decimal_places=2, read_only=True, allow_null=True
    )
    cost_rate_after = serializers.DecimalField(
        max_digits=12, decimal_places=2, read_only=True, allow_null=True
    )
    dry_run = serializers.BooleanField(read_only=True)
    as_of = serializers.DateTimeField(read_only=True)
    # Not ``read_only``: that would publish it as required, and it is omitted for a
    # caller who is not a workspace admin.
    projects = ResourceRateProjectSerializer(
        many=True,
        required=False,
        help_text="Per-project re-cost. Present for workspace Admins and Owners only.",
    )
    total_hours = serializers.DecimalField(max_digits=18, decimal_places=2, read_only=True)
    total_delta = serializers.DecimalField(max_digits=18, decimal_places=2, read_only=True)
    missing_rate_count_after = serializers.IntegerField(
        read_only=True,
        help_text="Active catalog resources with no rate once this change is saved.",
    )


class RateCoverageSerializer(serializers.Serializer[dict[str, Any]]):
    """Response for ``GET /resources/rate-coverage/``: how much logged time has a rate."""

    currency = serializers.CharField(read_only=True)
    as_of = serializers.DateTimeField(read_only=True)
    resource_count = serializers.IntegerField(read_only=True)
    missing_rate_count = serializers.IntegerField(read_only=True)
    logged_hours = serializers.DecimalField(max_digits=18, decimal_places=2, read_only=True)
    priced_hours = serializers.DecimalField(max_digits=18, decimal_places=2, read_only=True)
    unpriced_hours = serializers.DecimalField(max_digits=18, decimal_places=2, read_only=True)
    definitions = serializers.DictField(child=serializers.CharField(), read_only=True)
