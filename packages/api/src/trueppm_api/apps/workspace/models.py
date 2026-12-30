"""Workspace-level models — singleton config, membership, invites, groups (ADR-0087).

The *workspace* is the whole self-hosted installation (single-tenant; multi-tenancy
is Enterprise). It is introduced here for the first time to back the Workspace
settings pages (#517 General, #518 Members, #519 Groups & teams).

Key design points (see ADR-0087):
- ``Workspace`` is a singleton config row (``singleton_key=1``), lazily materialized
  on first access — no data migration. It does NOT extend ``VersionedModel`` (config
  is not a mobile-offline sync entity).
- ``WorkspaceRole`` is deliberately separate from the project-scoped ``Role``
  (#518): workspace permission tiers are coarser than project scheduling roles.
- ``WorkspaceMembership``/``Group``/``GroupMembership`` extend ``VersionedModel`` so
  they participate in the offline sync protocol and support direct permission
  queries — mirroring the ``ProjectMembership`` pattern (ADR-0070).
- A ``Group`` confers project access: ``GroupProject`` links a group to a project
  with a granted project ``Role``; membership is reconciled into ``ProjectMembership``
  rows by ``services.reconcile_group_access`` (the cascade).
"""

from __future__ import annotations

import datetime
import uuid

from django.conf import settings
from django.contrib.postgres.fields import ArrayField
from django.core.validators import MaxValueValidator, MinValueValidator
from django.db import models
from django.db.models.functions import Upper
from django.utils import timezone
from simple_history.models import HistoricalRecords

from trueppm_api.apps.access.models import Role, project_role_label, role_in_band_check
from trueppm_api.apps.projects.models import (
    DurationChangePercentPolicy,
    EstimationScale,
    Methodology,
    VersionedModel,
)

# MCAttributionAudience lives in scheduling.models (the gate consumer); imported
# here only as a choices set for the column. scheduling never imports workspace,
# so there is no cycle (ADR-0144).
from trueppm_api.apps.scheduling.models import MCAttributionAudience

INVITE_TTL_DAYS = 7  # ADR-0087 §4 — invite token validity window

# English month names, indexed 1–12, for the fiscal-year display label (#756).
# Hard-coded rather than derived from ``calendar``/``strftime`` because those are
# locale-sensitive and the workspace anchor must read identically regardless of
# the server's LC_TIME (UI copy is US-English per project convention).
_MONTH_NAMES = (
    "",
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
)


class WorkspaceRole(models.IntegerChoices):
    """Workspace-level permission tiers, separate from the project ``Role`` (#518).

    Ordinals follow the ADR-0072 100-unit banding so Enterprise can register
    intermediate roles (e.g. a billing-admin at 250) without an OSS renumber.
    Write access gates on ``role >= WorkspaceRole.ADMIN``; OWNER carries the
    last-owner guard (a workspace must never be left without an owner).

    Account *lifecycle* (active/guest/deactivated) is the orthogonal
    ``WorkspaceMembership.status`` field — a "guest" is a permission-limited
    external collaborator, not a separate role tier.
    """

    MEMBER = 100, "Member"
    ADMIN = 300, "Admin"
    OWNER = 400, "Owner"


class MemberStatus(models.TextChoices):
    """Account lifecycle for a workspace member (orthogonal to role)."""

    ACTIVE = "active", "Active"
    GUEST = "guest", "Guest"
    DEACTIVATED = "deactivated", "Deactivated"


class InviteStatus(models.TextChoices):
    PENDING = "pending", "Pending"
    ACCEPTED = "accepted", "Accepted"
    REVOKED = "revoked", "Revoked"
    EXPIRED = "expired", "Expired"
    # Terminal email-delivery failure (retries exhausted). Distinct from EXPIRED
    # (token lifetime lapsed): the raw token is cleared regardless so it cannot
    # linger at rest after the send path gives up. An admin can re-invite.
    FAILED = "failed", "Failed"


def _default_work_week() -> list[bool]:
    """Mon–Sun working-day flags; default Mon–Fri working, weekend off.

    A callable default is required so each row gets its own list rather than
    sharing one mutable instance across rows.
    """
    return [True, True, True, True, True, False, False]


def _default_allowed_attachment_types() -> list[str]:
    """Workspace seed allow-list — the system default (ADR-0153, #976).

    Sourced from the single canonical set so the column default and the
    historic hardcoded gate cannot drift. A callable default (not a literal)
    keeps the migration state stable and gives each row its own list; sorted so
    the ArrayField has a deterministic order.
    """
    from trueppm_api.apps.projects.attachment_policy import (
        SYSTEM_DEFAULT_ATTACHMENT_TYPES,
    )

    return sorted(SYSTEM_DEFAULT_ATTACHMENT_TYPES)


def _workspace_logo_upload_to(instance: Workspace, filename: str) -> str:
    """Storage key for an uploaded workspace logo (ADR-0149).

    A fresh UUID prefix per upload means a *Replace* never overwrites the prior
    file in place — the old blob is deleted explicitly on commit (avoiding a
    storage race) and the new URL cache-busts for free. Mirrors the
    ``TaskAttachment`` ``upload_to`` precedent (ADR-0075).
    """
    suffix = ".webp" if filename.lower().endswith(".webp") else ".png"
    # Stored under the shared local-dev branding root (gitignored, like
    # ``attachments/`` and ``media/``); prod points STORAGES at object storage.
    return f"branding/workspace-logo/{uuid.uuid4().hex}{suffix}"


class TermOverridePolicy(models.TextChoices):
    """How a workspace terminology default cascades to programs/projects (ADR-0116).

    OSS honors ``INHERIT`` and ``SUGGEST`` identically as "lower levels may
    override" — they differ only in whether the workspace default pre-fills a new
    project's create form. ``ENFORCE`` (locking the term so a program/project
    cannot override it) is an Enterprise capability: in the community edition it
    degrades to ``SUGGEST`` (no-op) unless a terminology-enforcement provider is
    registered (``apps.projects.iteration_label``, ``trueppm-enterprise#154``).
    """

    INHERIT = "inherit", "Inherit"
    SUGGEST = "suggest", "Suggest"
    ENFORCE = "enforce", "Enforce"


class OnboardingState(models.TextChoices):
    """Lifecycle of first-run setup for the workspace."""

    PENDING = "pending", "Pending"
    DISMISSED = "dismissed", "Dismissed"
    COMPLETED = "completed", "Completed"


class OnboardingStage(models.TextChoices):
    """The stage of first-run setup an admin is on."""

    WORKSPACE = "workspace", "Workspace"
    FIRST_PROJECT = "first_project", "First project"
    INVITE = "invite", "Invite"


class Workspace(models.Model):
    """Singleton installation-wide configuration (#517).

    Enforced single-row via the unique ``singleton_key`` (ADR-0081 pattern) and
    lazily created on first GET via :meth:`load` (ADR-0079 ``PhaseGateConfig``
    precedent) — there is intentionally no data migration to seed it.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    # Always 1 — the unique constraint makes a second row impossible.
    singleton_key = models.PositiveSmallIntegerField(default=1, editable=False, unique=True)

    name = models.CharField(max_length=255, default="TruePPM Workspace")
    # Read-only via the API. Self-hosted installs have no subdomain; the column
    # exists so a future hosted edition can populate it without a schema change.
    subdomain = models.CharField(max_length=63, blank=True, default="")
    # Fallback IANA timezone for a project that sets none. Read only through
    # ``notifications.services.resolve_quiet_hours_timezone`` (#3377), which interprets
    # a project's quiet-hours window and its default data date (#5189) in it —
    # Project.timezone wins where set, and this value is the next link before
    # ``settings.TIME_ZONE``. Not a display timezone: an instant shown to a person
    # is re-clocked from that person's own ``profiles.Profile.timezone``.
    timezone = models.CharField(max_length=64, default="UTC")
    # Structured fiscal-year anchor (#756): month (1–12) + day (1–31), replacing
    # the former free-text ``fiscal_year_start`` CharField. Year-agnostic — a
    # workspace whose FY starts April 1 stores (4, 1). Drives quarter labels and
    # boundaries across the workspace, including the Schedule timeline (#755).
    # Day-vs-month validity (no Feb 30) is enforced in the settings serializer,
    # which is the only write path; the model carries the coarse range validators.
    fiscal_year_start_month = models.PositiveSmallIntegerField(
        default=1,
        validators=[MinValueValidator(1), MaxValueValidator(12)],
    )
    fiscal_year_start_day = models.PositiveSmallIntegerField(
        default=1,
        validators=[MinValueValidator(1), MaxValueValidator(31)],
    )
    work_week = ArrayField(models.BooleanField(), size=7, default=_default_work_week)
    default_project_view = models.CharField(max_length=32, default="board")
    allow_guests = models.BooleanField(default=True)
    public_sharing = models.BooleanField(default=False)
    # Iteration-container label default for the whole workspace (ADR-0116, #1106) —
    # the non-null root of the Workspace → Program → Project inheritance chain. A
    # program/project whose own override is NULL resolves up to this value.
    # Display-only (ADR-0038/0111); never gates tabs, routes, or CPM.
    iteration_label = models.CharField(max_length=32, default="Sprint")
    # INHERIT/SUGGEST (OSS) allow lower-level overrides; ENFORCE (Enterprise) locks
    # the term downstream and is a no-op in the community edition (ADR-0116).
    iteration_label_override_policy = models.CharField(
        max_length=16,
        choices=TermOverridePolicy.choices,
        default=TermOverridePolicy.SUGGEST,
    )
    # Governs whether a program/project may override the workspace sharing
    # settings (public_sharing / allow_guests) — ADR-0135, #978. SUGGEST (OSS
    # default) lets lower scopes loosen *or* tighten freely; ENFORCE (Enterprise)
    # makes the workspace value a hard ceiling so downstream cannot loosen it.
    # ENFORCE is a no-op in the community edition (degrades to SUGGEST) unless a
    # sharing-enforcement provider is registered (``apps.projects.sharing_settings``).
    public_sharing_override_policy = models.CharField(
        max_length=16,
        choices=TermOverridePolicy.choices,
        default=TermOverridePolicy.SUGGEST,
    )
    # Per-workspace Monte Carlo forecast-history config (ADR-0144, #1232) — the
    # non-null root of the Workspace → Program → Project inheritance chain. A
    # program/project whose own override is NULL resolves up to these values via
    # ``scheduling.forecast_history_settings``. All three carry model-level defaults
    # that reproduce the pre-0143 behavior exactly (history on, cap 100, attribution
    # to Admin/Owner), so the migration is purely additive.
    mc_history_enabled = models.BooleanField(default=True)
    # Default matches settings.MC_HISTORY_CAP; the resolver clamps reads to
    # settings.MC_HISTORY_HARD_CAP (500) so a misconfigured value can't unbound the
    # nightly purge.
    mc_history_retention_cap = models.PositiveIntegerField(default=100)
    mc_history_attribution_audience = models.CharField(
        max_length=16,
        choices=MCAttributionAudience.choices,
        default=MCAttributionAudience.ADMIN_OWNER,
    )
    # Whether programs/projects may override the forecast-history config above
    # (ADR-0144, mirroring public_sharing_override_policy). SUGGEST (OSS default) =
    # downstream may override freely; ENFORCE = Enterprise hard lock (no-op in OSS —
    # stored but never enforced; the enforcement seam lives in
    # ``scheduling.forecast_history_settings``).
    mc_history_override_policy = models.CharField(
        max_length=16,
        choices=TermOverridePolicy.choices,
        default=TermOverridePolicy.SUGGEST,
    )
    # Workspace-wide default planning methodology (ADR-0107, issue 955) — the
    # non-null root of the Workspace → Program → Project methodology inheritance
    # chain (the "experience preset"). New projects pre-fill from this default;
    # the *effective* methodology a project displays is resolved computed-on-read
    # in ``apps.projects.methodology`` (project ?? program ?? workspace, gated by
    # the policy below). Default HYBRID mirrors Project/Program (ADR-0041), so the
    # migration is purely additive — every existing project keeps its own value.
    methodology = models.CharField(
        max_length=16,
        choices=Methodology.choices,
        default=Methodology.HYBRID,
    )
    # How the workspace default cascades to programs/projects (ADR-0107). Unlike
    # iteration_label/sharing, methodology is NOT-NULL on every scope (no null
    # "inherit" sentinel), so inheritance is POLICY-driven, not override-presence
    # driven: INHERIT/active-ENFORCE → the workspace default wins and the
    # per-scope picker is read-only; SUGGEST → each scope's own methodology is
    # honored (default — preserves today's behavior where each project owns its
    # methodology). ENFORCE is the Enterprise lock seam (trueppm-enterprise#144);
    # OSS registers no enforcement provider, so ENFORCE degrades to SUGGEST (the
    # methodology PATCH is allowed and the per-scope override wins).
    methodology_override_policy = models.CharField(
        max_length=16,
        choices=TermOverridePolicy.choices,
        default=TermOverridePolicy.SUGGEST,
    )
    # Workspace-wide default for how percent_complete reacts to a task duration
    # change (ADR-0151, #414) — the non-null root of the Workspace → Program →
    # Project inheritance chain. Default KEEP reproduces today's behavior exactly
    # (the PM-entered % is left untouched), so the migration is purely additive.
    # Resolved computed-on-read in ``apps.projects.task_duration_settings``.
    task_duration_change_percent_policy = models.CharField(
        max_length=16,
        choices=DurationChangePercentPolicy.choices,
        default=DurationChangePercentPolicy.KEEP,
    )
    # Whether programs/projects may override the policy above (ADR-0151, mirroring
    # public_sharing_override_policy). SUGGEST (OSS default) = downstream may
    # override freely; ENFORCE = Enterprise hard lock (stored but never enforced in
    # OSS — the enforcement seam lives in ``apps.projects.task_duration_settings``,
    # which registers no provider in the community edition, so ENFORCE → SUGGEST).
    task_duration_change_percent_override_policy = models.CharField(
        max_length=16,
        choices=TermOverridePolicy.choices,
        default=TermOverridePolicy.SUGGEST,
    )

    # Per-workspace estimation scale (ADR-0510, #2027) — the non-null root of the
    # Workspace → Program → Project inheritance chain. Default FIBONACCI reproduces
    # today's de-facto scale (the only hardcoded picker, StoryDetailDrawer, used
    # Fibonacci), so the migration is purely additive. Resolved computed-on-read in
    # ``apps.projects.estimation_scale``. There is NO override_policy — unlike the
    # duration policy / calendar, the scale is a plain PO/team preference with no
    # enforcement seam; it is freely overridable at every scope (OSS by
    # construction, ADR-0510). Display/input-only: it never touches the stored
    # integer ``story_points`` or any velocity/rollup math.
    estimation_scale = models.CharField(
        max_length=16,
        choices=EstimationScale.choices,
        default=EstimationScale.FIBONACCI,
    )

    # Workspace default for the near-critical float threshold, in WORKING days (ADR-1381
    # amendment, #4907) — the non-null root of the Workspace → Program → Project chain.
    # A task whose total float is above zero but no more than this is "near-critical"
    # (band ``near_critical`` on the driving-chain payload); float 0 or less is ``critical``.
    # Default 10 working days (two weeks): at 2 days a task is effectively an emergency,
    # so the amber band has to start well before that to warn anyone. Resolved
    # computed-on-read in ``apps.projects.near_critical_threshold``. No override_policy:
    # it only shades a display band and never moves a date, so it is freely overridable
    # at every scope (no enforcement seam, same as the estimation scale).
    near_critical_threshold_days = models.PositiveSmallIntegerField(
        default=10,
        validators=[MinValueValidator(1), MaxValueValidator(260)],
    )

    # Per-workspace default for the sprint story picker's "Ready only" filter
    # (ADR-0758, #2670) — the non-null root of the Workspace → Program → Project
    # inheritance chain. Default True: a story marked below Ready (unestimated,
    # missing/unmet acceptance criteria) is hidden from the picker's default view
    # rather than offered for commit. Resolved computed-on-read in
    # ``apps.projects.sprint_picker_settings``. Mirrors ``estimation_scale``: there
    # is NO override_policy — this is advisory UI guidance, never a commit-time
    # block (OSS by construction; a hard ENFORCE gate is out of scope, Enterprise).
    sprint_picker_ready_only_default = models.BooleanField(default=True)

    # Per-workspace attachment policy (ADR-0153, #976) — the non-null root of the
    # Workspace → Program → Project inheritance chain. ``attachments_enabled``
    # gates whether task FILE uploads are permitted (external links are a separate
    # capability, unaffected). ``allowed_attachment_types`` is the MIME allow-list,
    # seeded from the system default so the migration is purely additive and the
    # pre-0150 behavior is reproduced exactly. Both resolve computed-on-read in
    # ``apps.projects.attachment_policy``; clients read the serializer's
    # ``effective_*``/``inherited_*`` fields. A non-overridable security denylist
    # (text/html etc.) is subtracted on every read regardless of this value.
    attachments_enabled = models.BooleanField(default=True)
    allowed_attachment_types = ArrayField(
        models.CharField(max_length=255),
        default=_default_allowed_attachment_types,
    )
    # Whether programs/projects may override the attachment policy above
    # (ADR-0153, mirroring public_sharing_override_policy). SUGGEST (OSS default) =
    # downstream may narrow or widen freely; ENFORCE = Enterprise hard lock (no-op
    # in OSS — stored but never enforced; the enforcement seam lives in
    # ``apps.projects.attachment_policy``).
    attachments_override_policy = models.CharField(
        max_length=16,
        choices=TermOverridePolicy.choices,
        default=TermOverridePolicy.SUGGEST,
    )
    # Workspace-scope MCP/agent read consent (ADR-0678, #2482) — the non-null root
    # of the Workspace → Program → Project chain. Default True preserves the
    # pre-0678 behavior exactly (the instance switch, ADR-0497, remains the
    # operator's lever).
    #
    # why no ``mcp_override_policy`` here, breaking symmetry with the four
    # settings above: this cascade is RESTRICTIVE-ONLY (AND), not override. Any
    # scope may deny for itself and everything beneath it; no scope may grant over
    # another's denial. An ENFORCE lock would let a workspace admin force MCP back
    # ON for a team, which is exactly the "consent in name only" objection (#2415)
    # this control exists to answer. Turning it off org-wide — the only coherent
    # governance lever — already works through the AND.
    mcp_enabled = models.BooleanField(default=True)

    # Workspace area switches (ADR-1460, #4888). Each hides a whole domain area
    # (navigation, the command palette, notification rows) and shows the AreaOff page
    # on a link into it. They are NOT an authorization boundary: roles still decide
    # access and the area's API keeps reading and writing (ADR-0162). Agents is the
    # fourth switch and is ``mcp_enabled`` above, the one that is enforced.
    # ``db_default`` keeps a rolling update safe: an old pod inserting a row without
    # the column still gets "on" (migration rule 8).
    agile_enabled = models.BooleanField(default=True, db_default=True)
    resources_enabled = models.BooleanField(default=True, db_default=True)
    time_cost_enabled = models.BooleanField(default=True, db_default=True)

    # In-product feedback / report-a-bug link (#2392).
    #
    # A LINK, never a beacon: nothing is transmitted by rendering the control or
    # by opening it. The client assembles a prefilled URL the user reads and
    # edits before choosing to submit it, so a self-hosted (or air-gapped)
    # instance never phones home as a side effect of the feature existing.
    #
    # `feedback_url` empty means "use the built-in public tracker" — storing the
    # default here instead would freeze today's URL into every existing
    # workspace row, so an operator who never touched the setting could not be
    # moved off it by an upgrade.
    feedback_enabled = models.BooleanField(default=True)
    feedback_url = models.URLField(blank=True, default="")
    # The one currency every cost amount is in (ADR-1324, #754): Resource.cost_rate,
    # Project.budget and every derived actual / earned value. A label, not a
    # converter — there is no FX, so changing it re-labels existing amounts and
    # converts nothing. ISO-4217 shape is enforced by the settings serializer, the
    # only write path.
    #
    # ``db_default`` as well as ``default`` (migration rule 8): with only a Python
    # default, AddField sets a column default and then DROPs it, so during a rolling
    # update an old pod that saves the Workspace inserts a HistoricalWorkspace row
    # without this column and hits NOT NULL. A persistent DB default keeps that write
    # valid. ``default`` stays so an instance built in Python reads "USD", not the
    # unevaluated ``DatabaseDefault`` expression.
    currency = models.CharField(max_length=3, default="USD", db_default="USD")

    # Workspace-wide default working calendar (ADR-0441, #1987) — the root of the
    # Project → Program → Workspace → system-default inheritance chain. NULL = fall
    # through to the system default (Mon-Fri/8h/UTC); we do not seed a system-default
    # Calendar row, so the migration is purely additive and every existing project keeps
    # its own behavior (a project with no calendar resolved to the system default before
    # and still does when the workspace calendar is unset). Resolved computed-on-read in
    # ``apps.projects.calendar_settings`` and fed to CPM via ``scheduling.calendars``.
    # PROTECT so a Calendar still in use as the workspace default cannot be deleted.
    calendar = models.ForeignKey(
        "projects.Calendar",
        on_delete=models.PROTECT,
        related_name="+",
        null=True,
        blank=True,
    )
    # Whether programs/projects may override the workspace calendar above (ADR-0441,
    # mirroring the other *_override_policy fields). SUGGEST (OSS default) = downstream
    # may override freely; ENFORCE = Enterprise hard lock (no-op in OSS — stored but
    # never enforced; the enforcement seam lives in ``apps.projects.calendar_settings``,
    # which registers no provider in the community edition, so ENFORCE degrades to
    # SUGGEST). INHERIT hides the per-scope override affordance entirely.
    calendar_override_policy = models.CharField(
        max_length=16,
        choices=TermOverridePolicy.choices,
        default=TermOverridePolicy.SUGGEST,
    )

    # Workspace branding logo (ADR-0149, #969). Raster only (PNG/WebP) — SVG is
    # rejected at the serializer because it can embed <script> and the logo is
    # served from a public (AllowAny) endpoint. A plain FileField, not ImageField,
    # so the app carries no Pillow dependency (matches the TaskAttachment precedent,
    # ADR-0075); the validated content type is pinned in ``logo_mime`` so the serve
    # endpoint sets Content-Type from a trusted source rather than sniffing on read.
    logo = models.FileField(upload_to=_workspace_logo_upload_to, blank=True, default="")
    logo_mime = models.CharField(max_length=64, blank=True, default="")

    # First-run onboarding: a workspace fact, not a per-user one, so a second
    # admin resumes the same stage and a factory reset (``purge_workspace`` deletes this
    # row) re-arms it. ``db_default`` so an old pod writing ``HistoricalWorkspace``
    # during a rolling update does not hit NOT NULL. Transitions go through
    # ``services.set_onboarding_state`` which owns the table; never assign directly.
    onboarding_state = models.CharField(
        max_length=16,
        choices=OnboardingState.choices,
        default=OnboardingState.PENDING,
        db_default=OnboardingState.PENDING,
    )
    onboarding_stage = models.CharField(
        max_length=16,
        choices=OnboardingStage.choices,
        default=OnboardingStage.WORKSPACE,
        db_default=OnboardingStage.WORKSPACE,
    )
    # Set once, on the first transition to ``completed``; never overwritten.
    onboarding_completed_at = models.DateTimeField(null=True, blank=True)

    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)

    # Team-readable audit of singleton config changes (ADR-0107 §5). Workspace had
    # no history table before; this captures who/when/old→new for the methodology
    # default + override policy (and every other singleton field) via the existing
    # ``history_record_created`` signal that enterprise consumes for retention.
    history = HistoricalRecords()

    class Meta:
        db_table = "workspace_workspace"

    def __str__(self) -> str:
        return f"Workspace({self.name})"

    @classmethod
    def load(cls) -> Workspace:
        """Return the singleton, creating it on first access."""
        obj, _ = cls.objects.get_or_create(singleton_key=1)
        return obj

    @property
    def fiscal_year_start_display(self) -> str:
        """Human label for the fiscal-year anchor, e.g. ``"April 6"`` (#756).

        Read-only convenience exposed on the settings serializer for back-compat
        with any reader that previously consumed the free-text ``fiscal_year_start``.
        """
        return f"{_MONTH_NAMES[self.fiscal_year_start_month]} {self.fiscal_year_start_day}"


class WorkspaceMembership(VersionedModel):
    """A user's workspace-level role + account status (#518).

    Standalone through-model (not an M2M ``through=``) so it participates in
    offline sync and can be queried directly in permission checks — mirrors
    ``ProjectMembership`` (ADR-0070). A membership row is created lazily the
    first time an admin sets a user's role/status; users without a row default
    to OWNER if they are a Django superuser, else MEMBER (see
    ``permissions._workspace_membership_role``).
    """

    workspace = models.ForeignKey(
        Workspace,
        on_delete=models.CASCADE,
        related_name="memberships",
    )
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="workspace_memberships",
    )
    role = models.IntegerField(choices=WorkspaceRole.choices, default=WorkspaceRole.MEMBER)
    status = models.CharField(
        max_length=16, choices=MemberStatus.choices, default=MemberStatus.ACTIVE
    )
    # Mirrors ProjectMembership (#590): joined_at backfills via default=timezone.now;
    # role_changed_at is NULL until an actual role change.
    joined_at = models.DateTimeField(default=timezone.now, editable=False)
    role_changed_at = models.DateTimeField(null=True, blank=True, editable=False)
    # Resource-availability baseline (#542): the workspace-member denominator the
    # project-level allocation model (#489) compares its summed per-project
    # percentages against. Models the member not being fully available — parental
    # leave (40%), a part-time contract (60%), a known side commitment. The
    # effective_* bounds carve out a temporary baseline (e.g. a single quarter);
    # both NULL means it applies indefinitely. default=100 backfills every
    # existing row to "fully available" so the AddField migration is non-
    # interactive and the historical behaviour (everyone at 100%) is preserved.
    availability_percent = models.PositiveSmallIntegerField(
        default=100,
        validators=[MinValueValidator(0), MaxValueValidator(100)],
    )
    availability_effective_from = models.DateField(null=True, blank=True)
    availability_effective_to = models.DateField(null=True, blank=True)
    availability_notes = models.TextField(blank=True, default="")

    class Meta:
        db_table = "workspace_membership"
        constraints = [
            models.UniqueConstraint(
                fields=["workspace", "user"], name="uniq_workspace_membership_workspace_user"
            ),
        ]

    def __str__(self) -> str:
        return f"{self.user} — {WorkspaceRole(self.role).label} ({self.status})"


class WorkspaceInvite(models.Model):
    """A pending email invitation to join the workspace (#518, ADR-0087 §4).

    The raw token (``secrets.token_urlsafe``) is emailed in the accept link and
    never stored — only its SHA-256 hash lives here, so a database leak cannot
    be replayed into account takeover. Email delivery uses the transactional
    outbox pattern (``email_pending`` drained by ``tasks.drain_invite_emails``),
    mirroring ``Notification``.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    workspace = models.ForeignKey(
        Workspace,
        on_delete=models.CASCADE,
        related_name="invites",
    )
    email = models.EmailField()
    role = models.IntegerField(choices=WorkspaceRole.choices, default=WorkspaceRole.MEMBER)
    # SHA-256 of the raw token — the durable credential the accept endpoint
    # authenticates against. The raw token is never stored long-term.
    token_hash = models.CharField(max_length=64, unique=True, db_index=True)
    # Transient raw token, populated at create time so the async email drain can
    # build the accept link, then CLEARED on first successful send (and on
    # accept). Bounds at-rest exposure to the send delay; after send only the
    # hash remains, so a later DB leak cannot be replayed.
    email_token = models.CharField(max_length=64, blank=True, default="")
    invited_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="workspace_invites_sent",
    )
    status = models.CharField(
        max_length=16, choices=InviteStatus.choices, default=InviteStatus.PENDING
    )
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    expires_at = models.DateTimeField()
    accepted_at = models.DateTimeField(null=True, blank=True)
    accepted_user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="workspace_invites_accepted",
    )

    # Email delivery state — drained by tasks.drain_invite_emails (ADR-0087 §Durable).
    email_pending = models.BooleanField(default=False, db_index=True)
    email_sent_at = models.DateTimeField(null=True, blank=True)
    email_failed_at = models.DateTimeField(null=True, blank=True)
    email_attempts = models.PositiveIntegerField(default=0)

    class Meta:
        db_table = "workspace_invite"
        ordering = ["-created_at"]
        indexes = [
            models.Index(
                fields=["email_pending", "-created_at"],
                name="ix_invite_email_pending",
                condition=models.Q(email_pending=True),
            ),
            models.Index(fields=["status", "-created_at"], name="ix_invite_status"),
            # Functional, on the expression `email__iexact` compiles to
            # (`UPPER(email::text) = UPPER(%s)`): the invite-create path checks for a
            # pending invite this way right after the indexed `auth_user` lookup
            # (#3541, following #3504). A plain btree on `email` would index the
            # wrong thing and never be chosen. Declared in `Meta` rather than as
            # `RunSQL` so it survives a migration squash (migration rule 2).
            models.Index(Upper("email"), name="ix_invite_email_upper"),
        ]

    def __str__(self) -> str:
        return f"WorkspaceInvite({self.email} → {WorkspaceRole(self.role).label}, {self.status})"

    @staticmethod
    def default_expiry() -> datetime.datetime:
        return timezone.now() + datetime.timedelta(days=INVITE_TTL_DAYS)

    @property
    def is_expired(self) -> bool:
        return timezone.now() >= self.expires_at


INVITE_LINK_TTL_DAYS = 7
INVITE_LINK_MAX_REDEMPTIONS = 50


class WorkspaceInviteLink(models.Model):
    """A shareable join link an admin can paste into a chat (#1410).

    The link is deliberately weaker than it looks: holding it does **not** create an
    account or a membership. Redeeming it only asks the server to send an ordinary
    email-bound ``WorkspaceInvite`` at Member to an address the visitor types, so
    account creation still runs through the invite-accept path, where the email is
    fixed by the invite and proven by its delivery (the invariant noted beside
    ``ACCOUNT_ALLOW_REGISTRATION`` in settings). A leaked link therefore lets a
    stranger request an invite for a mailbox they control, never claim someone
    else's address.

    There is no ``role`` column on purpose: the link can only ever yield a Member
    invite, and a column would be one more place a higher role could be written.
    Only one link is live at a time; issuing a new one revokes the previous one, so
    "regenerate" is the revocation path. The raw token is returned once at issue and
    only its SHA-256 lives here, like ``WorkspaceInvite.token_hash``.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    workspace = models.ForeignKey(Workspace, on_delete=models.CASCADE, related_name="invite_links")
    token_hash = models.CharField(max_length=64, unique=True)
    created_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="workspace_invite_links",
    )
    created_at = models.DateTimeField(auto_now_add=True)
    expires_at = models.DateTimeField()
    revoked_at = models.DateTimeField(null=True, blank=True)
    # Invites this link has produced. Bounded so a leaked link cannot be used to
    # make the server mail an unbounded number of addresses.
    redemption_count = models.PositiveIntegerField(default=0)
    max_redemptions = models.PositiveIntegerField(default=INVITE_LINK_MAX_REDEMPTIONS)

    class Meta:
        db_table = "workspace_invite_link"
        ordering = ["-created_at"]

    def __str__(self) -> str:
        return f"WorkspaceInviteLink({self.created_at:%Y-%m-%d}, {self.redemption_count} used)"

    @staticmethod
    def default_expiry() -> datetime.datetime:
        return timezone.now() + datetime.timedelta(days=INVITE_LINK_TTL_DAYS)

    @property
    def is_live(self) -> bool:
        """Unrevoked, unexpired and under its redemption cap."""
        return (
            self.revoked_at is None
            and timezone.now() < self.expires_at
            and self.redemption_count < self.max_redemptions
        )


class Group(VersionedModel):
    """A workspace team/group (#519).

    Members are linked via the ``GroupMembership`` through-model; project
    associations via ``GroupProject``. Adding a group to a project confers the
    group's granted ``Role`` on every member by reconciling ``ProjectMembership``
    rows (``services.reconcile_group_access``).
    """

    workspace = models.ForeignKey(
        Workspace,
        on_delete=models.CASCADE,
        related_name="groups",
    )
    name = models.CharField(max_length=120)
    description = models.TextField(blank=True, default="")
    lead = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="groups_led",
    )

    class Meta:
        db_table = "workspace_group"
        ordering = ["name"]

    def __str__(self) -> str:
        return f"Group({self.name})"


class GroupMembership(VersionedModel):
    """Through-model linking a user to a :class:`Group` (#519)."""

    group = models.ForeignKey(
        Group,
        on_delete=models.CASCADE,
        related_name="memberships",
    )
    user = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.CASCADE,
        related_name="group_memberships",
    )
    joined_at = models.DateTimeField(default=timezone.now, editable=False)

    class Meta:
        db_table = "workspace_group_membership"
        constraints = [
            models.UniqueConstraint(
                fields=["group", "user"], name="uniq_group_membership_group_user"
            ),
        ]

    def __str__(self) -> str:
        return f"{self.user} ∈ {self.group}"


class GroupProject(models.Model):
    """Links a :class:`Group` to a project with the project ``Role`` it confers (#519).

    Uses the project-scoped ``Role`` enum (not ``WorkspaceRole``) because the
    cascade materializes ``ProjectMembership`` rows. The conferred role is
    capped below OWNER by serializer validation — a group can never confer
    project ownership (the last-owner guard must remain meaningful).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    group = models.ForeignKey(
        Group,
        on_delete=models.CASCADE,
        related_name="project_links",
    )
    project = models.ForeignKey(
        "projects.Project",
        on_delete=models.CASCADE,
        related_name="group_links",
    )
    role = models.IntegerField(choices=Role.choices, default=Role.MEMBER)
    added_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="group_projects_added",
    )
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table = "workspace_group_project"
        constraints = [
            models.UniqueConstraint(
                fields=["group", "project"], name="uniq_group_project_group_project"
            ),
            role_in_band_check("role", "group_project_role_in_band"),
        ]

    def __str__(self) -> str:
        return f"{self.group} → {self.project_id} ({project_role_label(self.role)})"


class ExportJobStatus(models.TextChoices):
    """Lifecycle of an async workspace export (ADR-0174)."""

    PENDING = "pending", "Pending"
    RUNNING = "running", "Running"
    SUCCESS = "success", "Success"
    FAILED = "failed", "Failed"


class WorkspaceExportJob(models.Model):
    """Tracks a full-workspace archive export (ADR-0174, #641).

    Plain (non-synced) model — an export job is server-side bookkeeping, never a
    mobile-offline entity. There is no FK to ``Workspace`` because it is a
    singleton; a job always concerns the one workspace. Mirrors ``taskruns.TaskRun``
    for the status/timestamp shape. The drain re-dispatches ``pending`` rows whose
    ``celery_task_id`` never got set (broker down at ``on_commit``); the nightly
    purge deletes rows past ``expires_at`` and their stored files.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    requested_by = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="workspace_exports",
    )
    status = models.CharField(
        max_length=10,
        choices=ExportJobStatus.choices,
        default=ExportJobStatus.PENDING,
        db_index=True,
    )
    celery_task_id = models.CharField(max_length=255, blank=True, default="", db_index=True)
    # Storage key (relative to the configured default storage), populated on success.
    file_path = models.CharField(max_length=512, blank=True, default="")
    file_size = models.BigIntegerField(null=True, blank=True)
    error_detail = models.TextField(blank=True, default="")
    # Download-link validity; past this the purge deletes the row + file (410 Gone).
    expires_at = models.DateTimeField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)
    started_at = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        db_table = "workspace_export_job"
        ordering = ["-created_at"]
        indexes = [
            # Drives the drain scan: pending rows awaiting (re-)dispatch.
            models.Index(fields=["status", "created_at"], name="wsexport_status_created_idx"),
            # Drives the nightly purge scan of expired download links.
            models.Index(fields=["expires_at"], name="wsexport_expires_idx"),
        ]

    def __str__(self) -> str:
        return f"WorkspaceExportJob({self.id}, {self.status})"


class AuditEventType(models.TextChoices):
    """Operational audit event verbs (ADR-0157, #859).

    The set is **additive-only**: new verbs may be appended over time, but an
    existing value is never renamed or removed — enterprise audit receivers and
    already-stored rows must stay valid against it.
    """

    MEMBER_ADDED = "member_added", "Member added"
    MEMBER_REMOVED = "member_removed", "Member removed"
    MEMBER_ROLE_CHANGED = "member_role_changed", "Member role changed"
    # #565. The program membership's freeform role label (``role_title``). It grants
    # no access, so it is a separate verb from MEMBER_ROLE_CHANGED: a consumer that
    # alerts on access changes must not fire on a relabel.
    MEMBER_ROLE_TITLE_CHANGED = "member_role_title_changed", "Member role label changed"
    # #2867. A status-only PATCH used to flip is_active and a membership status —
    # annoying, fully reversible, low audit value. Since #2832 it also revokes the
    # target's refresh tokens and Personal Access Tokens, and that revocation is
    # deliberately durable: reactivation does not restore them. The action's blast
    # radius changed and its audit treatment did not, so one Admin could permanently
    # destroy another member's credentials with the log holding no evidence — while
    # the DELETE path, which does strictly less, recorded MEMBER_REMOVED.
    MEMBER_STATUS_CHANGED = "member_status_changed", "Member status changed"
    OWNERSHIP_TRANSFERRED = "ownership_transferred", "Ownership transferred"
    PROJECT_CREATED = "project_created", "Project created"
    PROJECT_DELETED = "project_deleted", "Project deleted"
    PROJECT_RESTORED = "project_restored", "Project restored"
    # #2909. Publishing takes one project's shape — task names included — and
    # makes it readable by everyone in the workspace, which is a wider audience
    # than the source project's own members. Republishing additionally changes
    # what the house template resolves to for every future adopter. Both are
    # Admin-gated; neither was legible afterwards.
    TEMPLATE_PUBLISHED = "template_published", "Template published"
    # ADR-1720: the other end of the same line. Retiring changes what every PM in the
    # pool can start from, and leaves no trace in the gallery it empties.
    TEMPLATE_RETIRED = "template_retired", "Template retired"
    SETTINGS_CHANGED = "workspace_settings_changed", "Workspace settings changed"
    # ADR-1460, #4888: a workspace area switch turned on or off. metadata carries
    # ``key``, ``enabled`` and the optional ``reason``; ``GET /workspace/`` reads the
    # latest row per key for ``changed_by``/``changed_at``.
    CAPABILITY_CHANGED = "workspace_capability_changed", "Workspace area turned on or off"
    EXPORT_TRIGGERED = "workspace_export_triggered", "Workspace export triggered"
    # #2911. An invite is the account-provisioning path, and it was the one
    # administrative action that erased its own record: the admin list filters to
    # PENDING, so accepting or revoking made the row vanish from the only surface
    # that showed it, and no verb here replaced it. INVITE_ACCEPTED additionally
    # carries the inviter in metadata — the MEMBER_ADDED row written on the same
    # transaction has the *invitee* as its actor (the accept endpoint is
    # unauthenticated), so without this the log can say "X joined via invite" and
    # never who sent it.
    INVITE_SENT = "invite_sent", "Invite sent"
    INVITE_ACCEPTED = "invite_accepted", "Invite accepted"
    INVITE_REVOKED = "invite_revoked", "Invite revoked"
    # #1410. A shareable join link is a bearer credential an admin can paste into a
    # chat; issuing and revoking one are the moments it starts and stops being
    # one. Each redemption is recorded as INVITE_SENT with source "link".
    INVITE_LINK_CREATED = "invite_link_created", "Invite link created"
    INVITE_LINK_REVOKED = "invite_link_revoked", "Invite link revoked"
    # #3174. Calendars are shared workspace-level resources. Editing working_days,
    # hours_per_day, or a single holiday exception fans a CPM recompute across every
    # project bound to that calendar — including projects the actor is not a member
    # of, whose owners saw their finish dates move with nothing naming who did it or
    # why. This verb is the attribution half, so the movement is traceable. The
    # permission half closed in #3600: the write gate moved from the self-grantable
    # IsOrgAdmin derivation to IsWorkspaceAdminStrict (a stored WorkspaceRole.ADMIN).
    # That raises the bar on who may trigger the fan-out; it does not narrow the
    # fan-out, so this row is still the only record of who moved which dates.
    CALENDAR_CHANGED = "calendar_changed", "Calendar changed"
    # #3552, ADR-1120. The auth surface recorded failures and no successes: an SSO
    # provider could be created, repointed, widened, disabled or torn down, and its
    # client secret rotated, with nothing naming who did it or what the value was
    # before — while the serializer already treated an issuer repoint as dangerous
    # enough to refuse. These five are the admin-actioned and once-per-identity half
    # of that gap; login success is deliberately a ``trueppm.auth`` log line instead,
    # because its rate is set by request traffic and this table has no OSS retention.
    SSO_PROVIDER_CREATED = "sso_provider_created", "SSO provider created"
    SSO_PROVIDER_UPDATED = "sso_provider_updated", "SSO provider updated"
    SSO_PROVIDER_DELETED = "sso_provider_deleted", "SSO provider deleted"
    SSO_SECRET_ROTATED = "sso_secret_rotated", "SSO client secret rotated"
    # The admin "Test connection" probe. It changes nothing, but it is server-side egress
    # an admin triggers, so "who tried to reach our IdP, and when" is audit evidence in
    # the same way the config changes are. Failed probes are rows too (the endpoint still
    # answers 200), so the row records the attempt rather than only its success.
    SSO_PROVIDER_TEST_CONNECTION = (
        "sso_provider_test_connection",
        "SSO provider connection tested",
    )
    # Branch 3 of ``sso.services.resolve_user`` — an IdP identity binding itself to an
    # account that already exists. Branch 4 (auto-create) wrote MEMBER_ADDED and this
    # one wrote nothing, so the path that grants a federated credential over an
    # *existing* local account was the only one leaving no trace.
    SSO_ACCOUNT_LINKED = "sso_account_linked", "SSO account linked"
    # #754, ADR-1324. A resource's hourly cost rate is a salary proxy and has no
    # history (one current value), so changing it silently re-costs every past time
    # entry for that resource. This row is the only record of who changed it and from
    # what; its metadata carries the before/after rate, which is why it lives in this
    # Admin-only log rather than in a team-readable feed.
    RESOURCE_RATE_CHANGED = "resource_rate_changed", "Resource rate changed"
    RATE_EDITOR_GRANTED = "rate_editor_granted", "Rate editor granted"
    RATE_EDITOR_REVOKED = "rate_editor_revoked", "Rate editor revoked"
    # #5237. ``Resource.user`` is the sole identity test behind ``is_me``, the Board
    # "My tasks" filter and ``?mine=true`` (#3665), so linking a resource to an account
    # decides whose work it is. ``POST/DELETE /resources/{id}/link-user/`` is the only
    # write path; these rows record who pointed a resource at whom, and from whom.
    RESOURCE_USER_LINKED = "resource_user_linked", "Resource linked to user"
    RESOURCE_USER_UNLINKED = "resource_user_unlinked", "Resource unlinked from user"
    # #2927. An administrator emailed a member a single-use set-password link — the
    # recovery path for an account that has no local credential (an SSO-only member
    # whose provider was removed). It is a credential-issuing action taken on someone
    # else's account, so "who sent it to whom, and did it go out" is recorded even
    # when delivery failed: the row records the attempt, not only its success.
    MEMBER_SET_PASSWORD_LINK_SENT = (
        "member_set_password_link_sent",
        "Member set-password link sent",
    )
    # #1276. A split closes the parent program and moves its projects under new ones, with
    # no undo. No program verb existed here, so nothing named who restructured what; the
    # row's metadata carries where every project ended up.
    PROGRAM_SPLIT = "program_split", "Program split"


class AuditEvent(models.Model):
    """Append-only* operational audit row for workspace administration (ADR-0157, #859).

    *Mutable in OSS — the model makes no immutability/signing/retention guarantee;
    those are Enterprise concerns layered on via the ``audit_event_created`` signal
    (``workspace/signals.py``). OSS just records "who did what, when" at the
    workspace-admin grain (member/role/project/settings/export changes).

    Plain (non-synced) ``models.Model`` — like ``WorkspaceExportJob`` and
    ``SprintScopeChange``, an audit row is server-side operational metadata read
    only through the Owner/Admin surface; it is **never** a mobile-offline sync
    entity, so it carries no ``server_version``. There is no FK to ``Workspace``
    because the OSS workspace is a singleton — a row always concerns the one
    workspace (mirrors the ``WorkspaceExportJob`` rationale). The enterprise
    receiver resolves the workspace itself when mirroring events into its
    multi-tenant schema.

    Actor and target are stored both as a best-effort FK/id **and** a denormalized
    human-readable label, so the log stays readable after the user or target is
    deleted (the ``SprintScopeChange.subtask_name`` idiom).
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    actor = models.ForeignKey(
        settings.AUTH_USER_MODEL,
        on_delete=models.SET_NULL,
        null=True,
        blank=True,
        related_name="audit_events",
    )
    # Denormalized actor display captured at event time (email/name) so the row
    # remains human-readable even after the user is deleted (actor FK → NULL).
    actor_label = models.CharField(max_length=255, blank=True, default="")
    event_type = models.CharField(max_length=40, choices=AuditEventType.choices, db_index=True)
    target_type = models.CharField(max_length=40, blank=True, default="")
    # Best-effort pointer; may dangle after a hard delete — the denormalized
    # ``target_label`` is the source of truth for display.
    target_id = models.UUIDField(null=True, blank=True)
    target_label = models.CharField(max_length=512, blank=True, default="")
    metadata = models.JSONField(default=dict, blank=True)
    created_at = models.DateTimeField(auto_now_add=True, db_index=True)

    class Meta:
        db_table = "workspace_auditevent"
        ordering = ["-created_at"]
        indexes = [
            # Covers the ``?event_type=`` filter combined with the default
            # reverse-chron ordering. Name ≤ 30 chars (Postgres identifier limit).
            models.Index(fields=["event_type", "created_at"], name="auditevent_type_created_idx"),
        ]

    def __str__(self) -> str:
        return f"AuditEvent({self.event_type}, {self.created_at:%Y-%m-%d})"
