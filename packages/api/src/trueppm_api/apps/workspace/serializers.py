"""Serializers for the workspace app (#517/#518/#519, ADR-0087).

Wire format is snake_case (DRF default); the web hooks map to camelCase. Member
and group *read* serializers are plain ``Serializer`` subclasses fed pre-built
dicts by the viewsets — the member "row" is a join across ``auth.User``,
``WorkspaceMembership``, group memberships, and a project count, so there is no
single model to bind a ``ModelSerializer`` to.
"""

from __future__ import annotations

from typing import Any

from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers

from trueppm_api.apps.access.models import Role
from trueppm_api.apps.projects.methodology_advisory import METHODOLOGY_ADVISORY_NOTE
from trueppm_api.apps.workspace.capabilities import (
    CAPABILITY_FIELDS,
    agent_refusals_since_off,
    capabilities_payload,
    may_see_capability_actor,
)
from trueppm_api.apps.workspace.models import (
    _MONTH_NAMES,
    AuditEvent,
    ExportJobStatus,
    Group,
    MemberStatus,
    OnboardingStage,
    OnboardingState,
    Workspace,
    WorkspaceExportJob,
    WorkspaceRole,
)
from trueppm_api.apps.workspace.permissions import is_workspace_admin


def _max_fiscal_day(month: int) -> int:
    """Largest valid day-of-month for a *year-agnostic* fiscal anchor (#756).

    February is capped at 28 (not 29): the anchor stores no year, so a Feb 29
    start would be invalid in three years out of four. 30-day months reject 31.
    This keeps ``(month, day)`` valid in every calendar year, which is what the
    quarter-boundary math downstream assumes.
    """
    if month == 2:
        return 28
    if month in (4, 6, 9, 11):
        return 30
    return 31


# Deterministic avatar palette — index by a stable hash of the user id so a
# given user always renders the same dot color across sessions and clients.
_AVATAR_PALETTE = [
    "#1C6B3A",
    "#C17A10",
    "#7C3AED",
    "#0EA5E9",
    "#DC2626",
    "#0F766E",
    "#92400E",
    "#475569",
]


def initials_for(first_name: str, last_name: str, username: str) -> str:
    parts: list[str] = []
    if first_name:
        parts.append(first_name[0].upper())
    if last_name:
        parts.append(last_name[0].upper())
    if parts:
        return "".join(parts[:2])
    return username[:2].upper()


def display_name_for(first_name: str, last_name: str, username: str) -> str:
    name = f"{first_name} {last_name}".strip()
    return name or username


def color_for(user_id: Any) -> str:
    return _AVATAR_PALETTE[hash(str(user_id)) % len(_AVATAR_PALETTE)]


# ---------------------------------------------------------------------------
# #517 — Workspace general settings
# ---------------------------------------------------------------------------


class WorkspaceCapabilitySerializer(serializers.Serializer[Any]):
    """One workspace area switch in ``capabilities[]`` (ADR-1460)."""

    key = serializers.ChoiceField(choices=list(CAPABILITY_FIELDS))
    enabled = serializers.BooleanField()
    enforced = serializers.BooleanField(
        help_text="True only for agents: the server refuses MCP tokens while it is off. "
        "The other areas are hidden, not refused."
    )
    changed_by = serializers.CharField(
        allow_null=True,
        help_text="Who last flipped the switch. Shown only to a workspace Admin signed in "
        "as a person; null for everyone else and for every API token.",
    )
    changed_at = serializers.DateTimeField(allow_null=True)


class WorkspaceCapabilitiesSerializer(serializers.Serializer[Any]):
    """GET /api/v1/workspace/capabilities/ — the area switches and nothing else."""

    capabilities = WorkspaceCapabilitySerializer(many=True)


class NotifiedPersonSerializer(serializers.Serializer[Any]):
    """A Product Owner or Scrum Master told that Agile was turned off (ADR-1460)."""

    user_id = serializers.CharField()
    name = serializers.CharField()
    #: ``product_owner`` and/or ``scrum_master``.
    roles = serializers.ListField(child=serializers.CharField())


class WorkspaceSettingsSerializer(serializers.ModelSerializer[Workspace]):
    """GET/PATCH /api/v1/workspace/. ``subdomain`` is read-only (#517).

    The fiscal-year anchor is a structured ``(month, day)`` pair (#756). The
    free-text ``fiscal_year_start`` it replaced is no longer accepted;
    ``fiscal_year_start_display`` is a read-only convenience label.
    """

    # Read-only mirror of the ``Workspace.fiscal_year_start_display`` property —
    # ModelSerializer does not surface plain model properties automatically.
    fiscal_year_start_display = serializers.CharField(read_only=True)
    # Public URL the top bar / settings page render in an <img> (ADR-0149, #969).
    # Points at the AllowAny serve endpoint (the logo is non-sensitive branding,
    # and an <img> cannot send the JWT). ``null`` when no logo is set, so the UI
    # falls back to the letter-mark. The ``?v=`` cache-buster is the row's
    # updated_at epoch so a replace busts the browser/CDN cache.
    logo_url = serializers.SerializerMethodField()
    # Number of memberships whose lifecycle status is "guest". Backs the
    # "Enabled - N guests" readout on the Guest access toggle (#5102). An annotation,
    # not a column: the membership rows are the source of truth, so a stored counter
    # could drift from them. Read-only; ``to_representation`` withholds it from
    # callers below workspace ADMIN, since this route is readable by every member.
    guest_count = serializers.SerializerMethodField()
    # The four area switches as one list (ADR-1460): ``{key, enabled, enforced,
    # changed_by, changed_at}``. Readable by every member, because the web client of
    # every member needs it to hide off areas. ``changed_by`` is Admin-only.
    capabilities = serializers.SerializerMethodField()
    # Optional why for a switch change, stored on the audit row (ADR-1460 AI-review).
    capability_reason = serializers.CharField(
        write_only=True, required=False, allow_blank=True, max_length=500
    )
    # Typed confirmation for turning Agile off while a sprint is active: the
    # workspace's exact name (ADR-1460 §3). Ignored otherwise.
    confirm_text = serializers.CharField(write_only=True, required=False, allow_blank=True)
    counts_as_of = serializers.CharField(write_only=True, required=False, allow_blank=True)
    agent_refusals_since_off = serializers.SerializerMethodField()
    notified = serializers.SerializerMethodField()

    class Meta:
        model = Workspace
        fields = [
            "name",
            "subdomain",
            "timezone",
            "fiscal_year_start_month",
            "fiscal_year_start_day",
            "fiscal_year_start_display",
            "work_week",
            "default_project_view",
            "allow_guests",
            "public_sharing",
            # Whether programs/projects may override the sharing settings above
            # (ADR-0135, #978). SUGGEST (OSS default) = downstream may loosen or
            # tighten; ENFORCE = Enterprise hard ceiling (no-op in OSS).
            "public_sharing_override_policy",
            # Workspace-wide iteration-container label default + cascade policy
            # (ADR-0116, #1106). The non-null root of the inheritance chain.
            "iteration_label",
            "iteration_label_override_policy",
            # Per-workspace Monte Carlo forecast-history config (ADR-0144, #1232) —
            # the non-null root of the Workspace → Program → Project inheritance
            # chain. mc_history_override_policy gates whether programs/projects may
            # override (SUGGEST = yes in OSS; ENFORCE = Enterprise lock, no-op in OSS).
            "mc_history_enabled",
            "mc_history_retention_cap",
            "mc_history_attribution_audience",
            "mc_history_override_policy",
            # Workspace-wide default planning methodology + cascade policy (ADR-0107,
            # issue 955) — the non-null root of the Workspace → Program → Project
            # methodology chain. methodology_override_policy governs whether
            # programs/projects may override (SUGGEST = yes in OSS; INHERIT locks the
            # affordance; ENFORCE = Enterprise hard lock, no-op in OSS).
            "methodology",
            "methodology_override_policy",
            # Workspace-wide default for what happens to a task's percent-complete when
            # its duration changes (ADR-0151, #414) — the non-null root of the
            # Workspace → Program → Project chain. task_duration_change_percent_override_policy
            # gates whether programs/projects may override (SUGGEST = yes in OSS;
            # ENFORCE = Enterprise hard lock, no-op in OSS).
            "task_duration_change_percent_policy",
            "task_duration_change_percent_override_policy",
            # Workspace-wide default estimation scale (ADR-0510, #2027) — the non-null
            # root of the Workspace → Program → Project chain. No override_policy: the
            # scale is a plain PO/team preference, freely overridable at every scope
            # (no enforcement seam). Display/input-only — never touches story_points.
            "estimation_scale",
            # Workspace-wide default near-critical float threshold, in working days
            # (ADR-1381, #4907) — the non-null root of the Workspace → Program → Project
            # chain. No override_policy: it only shades a display band.
            "near_critical_threshold_days",
            # Workspace-wide default for the sprint story picker's "Ready only" filter
            # (ADR-0758, #2670) — the non-null root of the Workspace → Program →
            # Project chain. No override_policy: this is advisory UI guidance (which
            # stories the picker defaults to showing), freely overridable at every
            # scope, never a commit-time block.
            "sprint_picker_ready_only_default",
            # Per-workspace attachment policy (ADR-0153, #976) — the non-null root of
            # the Workspace → Program → Project chain. attachments_enabled gates task
            # file uploads (external links unaffected); allowed_attachment_types is the
            # MIME allow-list seeded from the system default. attachments_override_policy
            # gates whether programs/projects may override (SUGGEST = yes in OSS;
            # ENFORCE = Enterprise lock, no-op in OSS).
            "attachments_enabled",
            "allowed_attachment_types",
            "attachments_override_policy",
            # Workspace-scope MCP/agent read consent (ADR-0678, #2482) — the non-null
            # root of the chain. There is deliberately NO mcp_override_policy: the
            # cascade is restrictive-only (AND), so turning this off closes agent reads
            # workspace-wide, while turning it on never overrides a program's or
            # project's own denial. An ENFORCE-style lock that could force agent reads
            # back ON for a team is exactly the "consent in name only" objection this
            # control answers (#2415).
            "mcp_enabled",
            # Workspace area switches (ADR-1460, #4888). Hide-only: they hide the
            # area for everyone and never change what the API allows. A token may
            # not write any of these, nor ``mcp_enabled`` (WorkspaceSettingsView).
            "agile_enabled",
            "resources_enabled",
            "time_cost_enabled",
            "capabilities",
            "capability_reason",
            "confirm_text",
            "counts_as_of",
            "agent_refusals_since_off",
            "notified",
            # Workspace-wide default working calendar (ADR-0441, #1987) — the root of
            # the Project → Program → Workspace → system-default chain. Nullable: NULL =
            # fall through to the system default (Mon-Fri/8h/UTC). calendar_override_policy
            # gates whether programs/projects may override (SUGGEST = yes in OSS; INHERIT
            # locks the affordance; ENFORCE = Enterprise lock, no-op in OSS).
            "calendar",
            "calendar_override_policy",
            # In-product feedback / report-a-bug control (#2392). `feedback_enabled`
            # hides it entirely for locked-down installs; `feedback_url` repoints it
            # at the operator's own tracker or helpdesk. Empty URL = the built-in
            # public tracker (never stored, so an upgrade can move the default).
            "feedback_enabled",
            "feedback_url",
            # The one currency every cost amount is in (ADR-1324, #754). A label, not
            # a converter: there is no FX, so changing it converts nothing.
            "currency",
            # Public serve-endpoint URL for the uploaded workspace logo (ADR-0149,
            # #969), or null when unset. Read-only; mutated via /workspace/logo/.
            "logo_url",
            "guest_count",
        ]
        read_only_fields = [
            "subdomain",
            "fiscal_year_start_display",
            "logo_url",
            "guest_count",
        ]
        # An empty allow-list is a deliberate "no file types allowed" workspace
        # policy (ADR-0153, #976) — DRF maps the model ArrayField to allow_empty=
        # False by default, which would 400 a legitimate ``[]`` before
        # validate_allowed_attachment_types runs, so opt back in.
        extra_kwargs = {
            "allowed_attachment_types": {"allow_empty": True},
            # help_text via extra_kwargs, not on the model field and not by redeclaring
            # the field: model help_text lives in migration state and would generate an
            # AlterField for a documentation change, while redeclaring drops the
            # ModelSerializer-derived attributes. This is the only published description
            # of what the field does — the schema showed a bare 64-char string (#3377).
            "methodology": {
                "help_text": (
                    "Workspace default planning methodology preset. " + METHODOLOGY_ADVISORY_NOTE
                )
            },
            "currency": {
                "help_text": (
                    "ISO 4217 code every cost amount (rates, budgets, actual cost) is "
                    "shown in. A label only: there is no currency conversion, so "
                    "changing it re-labels existing amounts and converts nothing."
                )
            },
            "timezone": {
                "help_text": (
                    "IANA timezone identifier, e.g. 'Asia/Tokyo'. No 'auto' sentinel — "
                    "unlike the per-user profile timezone this one is resolved "
                    "server-side. It is the quiet-hours fallback for a project that sets "
                    "no timezone of its own, not a display timezone. A non-IANA value is "
                    "rejected with a 400."
                )
            },
        }

    def to_representation(self, instance: Workspace) -> dict[str, Any]:
        """Drop ``guest_count`` unless the caller is a workspace admin.

        ``GET /workspace/`` is readable by any active member, but the guest roster
        size is admin-facing. Without a request in context (internal callers) the
        field is withheld too: omission is the safe default.
        """
        data = super().to_representation(instance)
        request = self.context.get("request")
        if request is None or not is_workspace_admin(request.user):
            data.pop("guest_count", None)
        return data

    @extend_schema_field(WorkspaceCapabilitySerializer(many=True))
    @extend_schema_field(serializers.IntegerField(allow_null=True))
    def get_agent_refusals_since_off(self, obj: Workspace) -> int | None:
        """Admin with a session only: the agent activity log is admin-only."""
        if not may_see_capability_actor(self.context.get("request")):
            return None
        return agent_refusals_since_off(obj)

    @extend_schema_field(NotifiedPersonSerializer(many=True))
    def get_notified(self, obj: Workspace) -> list[dict[str, Any]]:
        """Empty on a read; the PATCH that turns Agile off fills it in."""
        return []

    def get_capabilities(self, obj: Workspace) -> list[dict[str, Any]]:
        """Each area switch; who changed it last only for a workspace Admin (ADR-1460)."""
        return capabilities_payload(
            obj, show_actor=may_see_capability_actor(self.context.get("request"))
        )

    @extend_schema_field(serializers.IntegerField())
    def get_guest_count(self, obj: Workspace) -> int:
        """Count of this workspace's members with guest status (excludes deactivated)."""
        return obj.memberships.filter(status=MemberStatus.GUEST).count()

    def get_logo_url(self, obj: Workspace) -> str | None:
        """Public serve-endpoint URL for the workspace logo, or ``None`` if unset."""
        if not obj.logo:
            return None
        version = int(obj.updated_at.timestamp()) if obj.updated_at else 0
        return f"/api/v1/workspace/logo/?v={version}"

    def validate_currency(self, value: str) -> str:
        """Accept an ISO-4217-shaped code (three letters), stored upper-case (ADR-1324).

        Shape only, not membership in the ISO list: the code is a display label for
        amounts (there is no FX), so an install using a currency newer than the list
        this build shipped with must not be refused.
        """
        code = (value or "").strip().upper()
        if len(code) != 3 or not code.isascii() or not code.isalpha():
            raise serializers.ValidationError("Use a three-letter ISO 4217 code, e.g. USD or EUR.")
        return code

    def validate_timezone(self, value: str) -> str:
        """Reject a non-IANA zone — this field is load-bearing as of #3377.

        Until #3377 nothing read ``Workspace.timezone``, so an unvalidated write was
        inert. It is now the second tier of the quiet-hours chain
        (``notifications.services.resolve_quiet_hours_timezone``), which cannot raise
        inside a dispatch path and therefore *silently* walks past an unparseable
        value. Without this validator an admin saving ``"Pacific Time"`` would get a
        200 and no signal anywhere that their quiet hours never moved.

        Same form as the sibling validators (``TaskRecurrenceRuleSerializer`` /
        ``UserProfileSerializer`` / ``ProjectSerializer``): ``ZoneInfo(value)`` in a
        try/except, NOT ``available_timezones()`` membership, so exactly the
        OS-tzdata strings a client's ``Intl….timeZone`` emits are accepted. Unlike the
        profile field there is no ``"auto"`` sentinel — the workspace root is resolved
        server-side, where there is no browser to ask.
        """
        from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

        stripped = (value or "").strip()
        if not stripped:
            raise serializers.ValidationError("Select a timezone for the workspace.")
        try:
            ZoneInfo(stripped)
        except (ZoneInfoNotFoundError, ValueError, OSError) as exc:
            raise serializers.ValidationError("Unknown IANA timezone.") from exc
        return stripped

    def validate_iteration_label(self, value: str) -> str:
        """The workspace label is the non-null root — reject empty (ADR-0116).

        Unlike the program/project overrides there is no "inherit" above the
        workspace, so a blank value cannot be normalized to NULL.
        """
        stripped = (value or "").strip()
        if not stripped:
            raise serializers.ValidationError(
                "Enter a default label for the iteration container (e.g. Sprint, Iteration, PI)."
            )
        return stripped

    def validate_work_week(self, value: list[bool]) -> list[bool]:
        if len(value) != 7:
            raise serializers.ValidationError("work_week must have exactly 7 entries (Mon-Sun).")
        return value

    def validate_allowed_attachment_types(self, value: list[str]) -> list[str]:
        """Normalize the workspace allow-list and reject security-denied types (ADR-0153).

        The workspace is the non-null root of the chain. Entries are lowercased
        and de-duplicated (deterministic order); a permanently-denied type
        (text/html etc.) is rejected outright rather than silently dropped, so an
        admin gets a clear error instead of a value that vanishes on the next read.
        An empty list is a valid (deliberate) "no types allowed" workspace policy.
        """
        from trueppm_api.apps.projects.attachment_policy import (
            DeniedAttachmentType,
            clean_attachment_type_list,
        )

        try:
            return clean_attachment_type_list(value)
        except DeniedAttachmentType as exc:
            raise serializers.ValidationError(
                f"{exc.args[0]!r} is blocked for security and cannot be allowed."
            ) from exc

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        """Reject a fiscal day that cannot exist in the chosen month (#756).

        PATCH may send only one of the pair, so fall back to the instance's
        current value for whichever field is absent before checking the matrix.
        """
        month = attrs.get(
            "fiscal_year_start_month",
            getattr(self.instance, "fiscal_year_start_month", 1),
        )
        day = attrs.get(
            "fiscal_year_start_day",
            getattr(self.instance, "fiscal_year_start_day", 1),
        )
        max_day = _max_fiscal_day(month)
        if day > max_day:
            raise serializers.ValidationError(
                {
                    "fiscal_year_start_day": (
                        f"{_MONTH_NAMES[month]} has no day {day}; "
                        f"the latest valid fiscal start in that month is {max_day}."
                    )
                }
            )
        return attrs


# ---------------------------------------------------------------------------
# #518 — Members
# ---------------------------------------------------------------------------


class WorkspaceMemberSerializer(serializers.Serializer[Any]):
    """Read serializer for a workspace member row (fed a pre-built dict)."""

    id = serializers.CharField()
    name = serializers.CharField()
    initials = serializers.CharField()
    color = serializers.CharField()
    email = serializers.EmailField()
    role = serializers.CharField()  # human label, e.g. "Admin"
    role_value = serializers.IntegerField()  # ordinal — use for comparisons
    groups = serializers.ListField(child=serializers.CharField())
    project_count = serializers.IntegerField()
    last_active = serializers.CharField(allow_null=True)
    status = serializers.CharField()
    # Resource-availability baseline (#542). The dict-builder emits the dates as
    # ISO strings (or None), so these mirror the ``last_active`` CharField pattern
    # rather than DateField — a read-only passthrough, no re-parsing.
    availability_percent = serializers.IntegerField()
    availability_effective_from = serializers.CharField(allow_null=True)
    availability_effective_to = serializers.CharField(allow_null=True)
    availability_notes = serializers.CharField(allow_blank=True)
    # SSO / 2FA are Enterprise identity features — always false in OSS, surfaced
    # read-only so the members table renders without conditional columns.
    sso = serializers.BooleanField()
    two_fa = serializers.BooleanField()
    # Admin/Owner only, absent for every other caller (#5066). False = no usable
    # local password (an SSO-only account), i.e. the member the set-password-link
    # action applies to; the action's own refusals (role ceiling, operator account,
    # no email) are still decided server-side.
    has_password = serializers.BooleanField(required=False)


class WorkspaceMemberUpdateSerializer(serializers.Serializer[Any]):
    """PATCH body for a member — role, status, and/or availability baseline (#518/#542)."""

    role = serializers.IntegerField(required=False)
    status = serializers.ChoiceField(choices=MemberStatus.choices, required=False)
    # Resource-availability baseline (#542). All optional; a key's *presence*
    # (not truthiness) drives the update in the view, so 0% and an explicit-null
    # date clear are distinguishable from "field omitted". from<=to is enforced
    # authoritatively in the view after the partial merge (a PATCH may set only
    # one bound against a stored other bound), with an early check here when both
    # bounds arrive together.
    availability_percent = serializers.IntegerField(required=False, min_value=0, max_value=100)
    availability_effective_from = serializers.DateField(required=False, allow_null=True)
    availability_effective_to = serializers.DateField(required=False, allow_null=True)
    availability_notes = serializers.CharField(required=False, allow_blank=True, max_length=2000)

    _MEMBER_FIELDS = (
        "role",
        "status",
        "availability_percent",
        "availability_effective_from",
        "availability_effective_to",
        "availability_notes",
    )

    def validate_role(self, value: int) -> int:
        valid = {r.value for r in WorkspaceRole}
        if value not in valid:
            raise serializers.ValidationError(f"Invalid role. Choose from {sorted(valid)}.")
        return value

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        if not any(field in attrs for field in self._MEMBER_FIELDS):
            raise serializers.ValidationError(
                "Provide at least one of: role, status, availability_percent, "
                "availability_effective_from, availability_effective_to, availability_notes."
            )
        eff_from = attrs.get("availability_effective_from")
        eff_to = attrs.get("availability_effective_to")
        if eff_from is not None and eff_to is not None and eff_from > eff_to:
            raise serializers.ValidationError(
                {"availability_effective_to": "Must be on or after availability_effective_from."}
            )
        return attrs


class WorkspaceInviteSerializer(serializers.Serializer[Any]):
    """Read serializer for one workspace invite (#518, #2911).

    Not "a pending invite" any more: ``GET /workspace/invites/?status=`` reads
    terminal rows too, so ``accepted_at``/``accepted_by`` carry the outcome. Both
    are null on a row that was never accepted, which is every ``pending``,
    ``revoked``, ``expired`` and ``failed`` invite.
    """

    id = serializers.CharField()
    email = serializers.EmailField()
    role = serializers.CharField()  # human label
    role_value = serializers.IntegerField()
    status = serializers.CharField()
    invited_by = serializers.CharField(allow_null=True)  # initials
    created_at = serializers.DateTimeField()
    expires_at = serializers.DateTimeField()
    accepted_at = serializers.DateTimeField(allow_null=True)
    # Initials, matching invited_by — the outcome column has no reason to widen
    # the PII this already-sensitive admin list carries.
    accepted_by = serializers.CharField(allow_null=True)


class WorkspaceInviteCreateSerializer(serializers.Serializer[Any]):
    """POST body to create an invite (#518)."""

    email = serializers.EmailField()
    role = serializers.IntegerField(default=WorkspaceRole.MEMBER)

    def validate_role(self, value: int) -> int:
        valid = {r.value for r in WorkspaceRole}
        if value not in valid:
            raise serializers.ValidationError(f"Invalid role. Choose from {sorted(valid)}.")
        return value


# Bounded so one request is one screenful of rows, not a mail-merge (#1410).
MAX_BULK_INVITES = 20


class WorkspaceInviteBulkSerializer(serializers.Serializer[Any]):
    """POST body for ``/workspace/invites/bulk/``: up to 20 email + role rows (#1410)."""

    invites = serializers.ListField(
        child=WorkspaceInviteCreateSerializer(), max_length=MAX_BULK_INVITES
    )

    def validate_invites(self, value: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Reject an empty list and collapse repeated addresses (first row wins).

        Email addresses compare case-insensitively everywhere else in the invite
        path (``email__iexact``), so ``Ana@x.io`` and ``ana@x.io`` are one person
        and must yield one invite, not two rows that race each other.
        """
        if not value:
            raise serializers.ValidationError("Add at least one email address.")
        seen: set[str] = set()
        unique: list[dict[str, Any]] = []
        for row in value:
            key = row["email"].lower()
            if key not in seen:
                seen.add(key)
                unique.append(row)
        return unique


class WorkspaceInviteBulkResultSerializer(serializers.Serializer[Any]):
    """One row of the bulk-invite response (#1410).

    ``outcome`` is ``invited`` (a new invite was queued, ``invite`` carries it),
    ``already_pending`` or ``already_member`` (nothing was sent; ``invite`` is null).
    """

    email = serializers.EmailField()
    outcome = serializers.ChoiceField(choices=["invited", "already_pending", "already_member"])
    invite = WorkspaceInviteSerializer(allow_null=True)


class WorkspaceInviteBulkResponseSerializer(serializers.Serializer[Any]):
    results = WorkspaceInviteBulkResultSerializer(many=True)


class WorkspaceInviteLinkSerializer(serializers.Serializer[Any]):
    """The current shareable join link's metadata, never its token (#1410).

    ``active`` is false when there is no unrevoked, unexpired link with redemptions
    left; the other fields then describe the last link, or are null if none exists.
    ``role`` is always ``Member``: a link cannot grant anything else.
    """

    active = serializers.BooleanField()
    role = serializers.CharField()
    created_at = serializers.DateTimeField(allow_null=True)
    expires_at = serializers.DateTimeField(allow_null=True)
    redemption_count = serializers.IntegerField()
    max_redemptions = serializers.IntegerField()


class WorkspaceInviteLinkIssuedSerializer(WorkspaceInviteLinkSerializer):
    """Response to issuing a link: the metadata plus the raw token, shown ONCE.

    The server keeps only the token's hash, so a lost token cannot be re-read;
    issue a new link instead (which revokes this one).
    """

    token = serializers.CharField()


class InviteLinkRedeemSerializer(serializers.Serializer[Any]):
    """POST body for redeeming a shareable link: the token and the visitor's email."""

    token = serializers.CharField(max_length=128)
    email = serializers.EmailField()


class InviteLinkRedeemResponseSerializer(serializers.Serializer[Any]):
    """202 body of a link redemption: identical whether or not a mail was queued."""

    queued = serializers.BooleanField()
    detail = serializers.CharField()


class InviteAcceptResponseSerializer(serializers.Serializer[Any]):
    """Success body of ``POST /workspace/invites/accept/`` (#3448)."""

    detail = serializers.CharField()
    username = serializers.CharField()


class InviteAcceptSerializer(serializers.Serializer[Any]):
    """POST body to accept an invite. username/password required only when no
    account already exists for the invited email."""

    token = serializers.CharField()
    username = serializers.CharField(required=False, allow_blank=True, default="")
    password = serializers.CharField(
        required=False,
        allow_blank=True,
        default="",
        write_only=True,
        style={"input_type": "password"},
    )


# ---------------------------------------------------------------------------
# #519 — Groups & teams
# ---------------------------------------------------------------------------


class GroupProjectLinkSerializer(serializers.Serializer[Any]):
    """A project a group grants access to, with the conferred role (#2253).

    Documents the object shape (drf-spectacular) rather than an opaque dict, so
    the management UI has a typed ``{id, name, role, role_label}`` to render the
    granted role and revoke by project UUID.
    """

    id = serializers.CharField()
    name = serializers.CharField()
    role = serializers.IntegerField()
    role_label = serializers.CharField()


class GroupSerializer(serializers.Serializer[Any]):
    """Read serializer for a group row (fed a pre-built dict)."""

    id = serializers.CharField()
    name = serializers.CharField()
    description = serializers.CharField(allow_blank=True)
    lead = serializers.CharField(allow_null=True)  # initials
    lead_user_id = serializers.CharField(allow_null=True)
    member_count = serializers.IntegerField()
    members = serializers.ListField(child=serializers.DictField())
    projects = GroupProjectLinkSerializer(many=True)


class GroupWriteSerializer(serializers.ModelSerializer[Group]):
    """POST/PATCH body for a group (#519)."""

    class Meta:
        model = Group
        fields = ["name", "description", "lead"]
        extra_kwargs = {
            "description": {"required": False},
            "lead": {"required": False, "allow_null": True},
        }


class GroupMemberAddSerializer(serializers.Serializer[Any]):
    """POST /groups/{id}/members/ — add a member to a group (#519).

    ``user`` is the stock ``auth.User`` integer PK (TruePPM has no custom user
    model), not a UUID.
    """

    user = serializers.IntegerField()


class GroupProjectWriteSerializer(serializers.Serializer[Any]):
    """POST /groups/{id}/projects/ — link a group to a project with a conferred role."""

    project = serializers.UUIDField()
    role = serializers.IntegerField(default=Role.MEMBER)

    def validate_role(self, value: int) -> int:
        valid = {r.value for r in Role}
        if value not in valid:
            raise serializers.ValidationError(f"Invalid role. Choose from {sorted(valid)}.")
        # A group can never confer project ownership — the last-owner guard must
        # stay meaningful (ADR-0087 §5).
        if value >= Role.OWNER:
            raise serializers.ValidationError("A group cannot confer the Owner role.")
        return value


# ---------------------------------------------------------------------------
# #641 — Workspace lifecycle (ADR-0174)
# ---------------------------------------------------------------------------


class TransferOwnershipSerializer(serializers.Serializer[Any]):
    """POST body for transfer-ownership.

    ``new_owner_user_id`` is the stock ``auth.User`` integer PK (TruePPM has no
    custom user model), not a UUID.
    """

    new_owner_user_id = serializers.IntegerField()


class WorkspaceExportJobSerializer(serializers.ModelSerializer[WorkspaceExportJob]):
    """Read serializer for an export job's status and download affordance (#641)."""

    download_url = serializers.SerializerMethodField()

    class Meta:
        model = WorkspaceExportJob
        fields = [
            "id",
            "status",
            "file_size",
            "error_detail",
            "expires_at",
            "created_at",
            "started_at",
            "completed_at",
            "download_url",
        ]
        read_only_fields = fields

    def get_download_url(self, obj: WorkspaceExportJob) -> str | None:
        """Authenticated download path, present only once the archive is ready.

        Returns a relative API path (not a raw storage URL) so the archive is
        always fetched through the owner-gated download endpoint (ADR-0174).
        """
        if obj.status != ExportJobStatus.SUCCESS:
            return None
        return f"/api/v1/workspace/export/{obj.id}/download/"


class AuditEventSerializer(serializers.ModelSerializer[AuditEvent]):
    """Read serializer for an operational audit row (ADR-0157, #859).

    Exposes both the actor FK id and the denormalized ``actor_label`` so the row
    stays readable after the user is deleted (the FK then resolves to null). The
    integer ``actor_id`` is the stock ``auth.User`` PK (TruePPM has no custom user
    model); ``target_id`` is a nullable UUID best-effort pointer.
    """

    actor_id = serializers.IntegerField(read_only=True, allow_null=True)
    # Declared as a plain string rather than letting ModelSerializer infer a
    # ChoiceField. A ChoiceField emits an `event_type`-named enum component that
    # collides with the webhook `event_type` enum (also `EventTypeEnum`), which
    # makes drf-spectacular hash-rename the existing stable component — a
    # schema-drift regression (project memory project_drf_enum_name_collision).
    # This is a read-only log field; the allowed values live in AuditEventType.
    event_type = serializers.CharField(read_only=True)

    class Meta:
        model = AuditEvent
        fields = [
            "id",
            "event_type",
            "actor_id",
            "actor_label",
            "target_type",
            "target_id",
            "target_label",
            "metadata",
            "created_at",
        ]
        read_only_fields = fields


class OnboardingSerializer(serializers.Serializer):  # type: ignore[type-arg]
    """GET/PATCH /api/v1/workspace/onboarding/ response."""

    state = serializers.ChoiceField(choices=OnboardingState.choices, source="onboarding_state")
    stage = serializers.ChoiceField(choices=OnboardingStage.choices, source="onboarding_stage")
    completed_at = serializers.DateTimeField(
        source="onboarding_completed_at", read_only=True, allow_null=True
    )


class OnboardingPatchSerializer(serializers.Serializer):  # type: ignore[type-arg]
    """Request body for PATCH /workspace/onboarding/; at least one key is required."""

    state = serializers.ChoiceField(choices=OnboardingState.choices, required=False)
    stage = serializers.ChoiceField(choices=OnboardingStage.choices, required=False)

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        if not attrs:
            raise serializers.ValidationError("Provide state, stage, or both.")
        return attrs
