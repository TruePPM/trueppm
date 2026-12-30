"""Serializers for the access app."""

from __future__ import annotations

import re
from typing import Any

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db.models import Q, QuerySet, Value
from django.db.models.functions import Lower
from drf_spectacular.utils import (
    extend_schema_field,
    extend_schema_serializer,
    inline_serializer,
)
from rest_framework import serializers

from trueppm_api.apps.access.groups import ALL_AUTO_GROUP_KEYS
from trueppm_api.apps.access.models import (
    ExternalStakeholder,
    ProgramMembership,
    ProgramUserDefinedMentionGroup,
    ProjectMembership,
    Role,
    UserDefinedMentionGroup,
    program_role_label,
    project_role_label,
)
from trueppm_api.apps.access.permissions import (
    _membership_role,
    _program_membership_role,
)
from trueppm_api.apps.access.permissions import is_workspace_operator as _is_workspace_operator
from trueppm_api.apps.profiles.models import DateFormat, RoleContext
from trueppm_api.apps.profiles.serializers import HIDDEN_VIEWS_DEPRECATED_SCHEMA
from trueppm_api.apps.workspace.models import WorkspaceRole
from trueppm_api.apps.workspace.permissions import (
    _workspace_membership_role,
    is_workspace_admin,
    workspace_role_for_user,
)
from trueppm_api.apps.workspace.serializers import display_name_for

User = get_user_model()

# A mention group key must be a valid mention token (the name class of
# notifications.services._MENTION_RE) so it is actually addressable as @name.
_GROUP_NAME_RE = re.compile(r"^[A-Za-z0-9_.-]+$")

# Refusal copy for an unreachable membership target. Deliberately identical for
# "no such account" and "an account you may not name" so the field leaks no
# existence oracle — the same reasoning as ``ProjectSerializer.copy_settings_from``.
_UNREACHABLE_TARGET_ERROR = (
    "No such user, or not someone you can add. You can add people you already share a "
    "project or program with; ask a workspace admin to invite anyone else."
)

_USER_IMMUTABLE_ERROR = (
    "A membership's user cannot be changed. Remove this member and add the other account."
)

_TARGET_HELP_TEXT = (
    "The stock auth.User integer primary key of the account to add. Bounded to accounts "
    "you can already reach: a workspace Admin may name any active account; anyone else "
    "may name themselves or somebody already on a project or program roster they belong "
    "to. Deactivated accounts are never accepted. An id outside that set is refused with "
    "400 and the same message a nonexistent id gets, so this field is not an existence "
    "oracle — use a workspace invite to bring in anyone further out. Accepted on add "
    "only; a membership's user cannot be changed."
)


def reachable_membership_targets(actor: Any, *, request: Any = None) -> QuerySet[Any]:
    """Accounts ``actor`` may name as the target of a membership write (#3641).

    Membership writes take a bare ``auth.User`` integer primary key and answer with
    the target's ``user_detail`` — including their email address. Left unbounded that
    turns a self-minted project into an address-lookup oracle over sequential ids
    (``POST /api/v1/projects/`` is ungated and mints the caller as Owner), which is
    the harvest #815 and #891 were fixed to prevent. So the target set is bounded to
    accounts the caller can *already* read, and a membership grant can therefore never
    disclose an account they could not already see.

    Two tiers, both mirroring rules the install already enforces elsewhere:

    * **Workspace ADMIN or above** reaches every active account. That is the branch
      ``WorkspaceMemberListView`` already takes for the directory listing, and the
      principal that already owns ``/workspace/invites/`` and
      ``/workspace/groups/{id}/members/``. It is not self-grantable: an implicit role
      is MEMBER (superuser bootstrap aside) and an explicit row is written only by an
      existing admin (``workspace_role_for_user``).
    * **Everyone else** reaches themselves plus the people already introduced to a
      project or program roster they belong to — the same "must already be a member"
      constraint ``validate_lead`` and the mention-group ``_member_user_or_400``
      helper apply, with the caller exempt exactly as in
      ``seed.importer._resolve_accounts`` (#1057).

    The caller's *own* membership must be live, but the target's need not be: a revoked
    row is still evidence that somebody with reach introduced that account to this
    roster, and requiring a live one would make re-adding a member you just removed
    impossible — the revive path ``_revive_revoked_membership`` exists for (#3410).

    So "reachable" means **ever introduced to a roster I am on**, not *currently
    readable there*. The deliberate consequence: somebody revoked from a project before
    the caller joined it is nameable even though the caller never saw them on it. That
    is bounded to accounts already adjacent to the caller's own projects, never the
    install, and it is the price of keeping re-add working. Do not silently narrow this
    to the live set without restoring the re-add path some other way.

    ``is_active=False`` accounts are excluded at every tier, matching ``UserSearchView``:
    the deactivated pool is admin-only state (#1724) and must not be reachable through
    a roster write either.

    Bringing in somebody outside that set is the invite path
    (``POST /api/v1/workspace/invites/``). It is keyed on an email address the inviter
    must already possess, so it discloses nothing — it is the reason this narrowing does
    not strand onboarding.

    Args:
        actor: The requesting user. An anonymous or deactivated principal reaches nobody.
        request: The DRF request, when there is one. Resolving the workspace role
            through it populates the per-request cache the permission layer reads, so a
            workspace-scoped permission class added to these viewsets later does not
            silently resolve the same role a second time.

    Returns:
        A ``User`` queryset of the accounts ``actor`` may name.
    """
    role = (
        _workspace_membership_role(request)
        if request is not None
        else workspace_role_for_user(actor)
    )
    if role is None:
        return User.objects.none()

    active = User.objects.filter(is_active=True)
    if role >= WorkspaceRole.ADMIN:
        return active

    # Subqueries rather than a join + ``.distinct()``: a caller on many projects would
    # otherwise fan the join out per shared roster row, and a bare ``.distinct()`` is
    # silently defeated by any model ordering the queryset picks up.
    # The actor's own row must be live and its scope must still exist — a trashed
    # project's roster is unreadable (``_get_project_or_404`` filters it out), so it
    # must not confer reach either. Archived is deliberately NOT excluded: an archived
    # project is read-only, not invisible, and its members still see each other.
    actor_project_ids = ProjectMembership.objects.filter(
        user=actor, is_deleted=False, project__is_deleted=False
    ).values("project_id")
    actor_program_ids = ProgramMembership.objects.filter(
        user=actor, is_deleted=False, program__is_deleted=False
    ).values("program_id")
    return active.filter(
        Q(pk=actor.pk)
        | Q(
            pk__in=ProjectMembership.objects.filter(project_id__in=actor_project_ids).values(
                "user_id"
            )
        )
        | Q(
            pk__in=ProgramMembership.objects.filter(program_id__in=actor_program_ids).values(
                "user_id"
            )
        )
    )


ROSTER_EMAIL_HELP_TEXT = (
    "The member's email address, or null. Returned only to the member themself, to a "
    "workspace Admin, and to an Admin of the roster being read (project Admin, program "
    "Admin, or team Admin); null for everyone else."
)


class EmailVisibilityMixin:
    """The #1727 rule for who may read an account's email, shared by every nested user.

    Used by roster rows (:class:`RosterEmailMixin`) and by the project and program
    ``lead_detail`` (#5222), so the lead's address follows the same decision as the
    membership roster beside it rather than a second, drifting copy of the rule.
    The address is returned only to (a) the account itself, (b) a workspace Admin by
    the *stored* role — never ``IsOrgAdmin``, which any account can grant itself
    (#3569) — and (c) an Admin of the container being read. A serializer built
    without a request in its context reveals nothing.
    """

    context: dict[str, Any]

    def _roster_scope(self, instance: Any) -> str:
        """Cache key naming the container this row's roster belongs to."""
        raise NotImplementedError

    def _is_roster_admin(self, request: Any, instance: Any) -> bool:
        """Whether the caller is an Admin of the container this roster belongs to."""
        raise NotImplementedError

    def _may_see_email_of(self, user_id: Any, instance: Any) -> bool:
        """Whether the caller may read the email of ``user_id`` shown on ``instance``."""
        request = self.context.get("request")
        user = getattr(request, "user", None)
        if user is None or not user.is_authenticated:
            return False
        if user_id is not None and user_id == user.pk:
            return True
        # One decision per container per response, so a list stays O(1) queries.
        cache: dict[str, bool] = self.context.setdefault("_roster_email_visible", {})
        key = self._roster_scope(instance)
        if key not in cache:
            # The workspace-Admin answer is per caller, not per container, so it is
            # resolved once per response under its own key; keyed per container it
            # would re-run `workspace_role_for_user` for every row of a list.
            ws_key = "workspace-admin"
            if ws_key not in cache:
                cache[ws_key] = is_workspace_admin(user)
            cache[key] = cache[ws_key] or self._is_roster_admin(request, instance)
        return cache[key]


class RosterEmailMixin(EmailVisibilityMixin):
    """Fill ``user_detail.email`` on a roster row for callers allowed to see it (#1727).

    A roster used to echo every co-member's ``auth.User.email`` to a Viewer, the same
    harvest ``ResourceSerializer`` (#891) was hardened against; the gate is
    :class:`EmailVisibilityMixin`.
    """

    def _may_see_email(self, instance: Any) -> bool:
        return self._may_see_email_of(instance.user_id, instance)

    def to_representation(self, instance: Any) -> dict[str, Any]:
        data: dict[str, Any] = super().to_representation(instance)  # type: ignore[misc]
        if data.get("user_detail") and self._may_see_email(instance):
            data["user_detail"]["email"] = instance.user.email
        return data


class _ReachableMembershipTargetMixin:
    """Bounds a membership write serializer's ``user`` field to reachable accounts.

    ``user`` is declared with an **empty** queryset on the concrete serializers, so a
    serializer built without a request context resolves nobody rather than everybody —
    the field is its own IDOR gate, failing closed. Here the real, caller-scoped
    queryset is swapped in (the structural precedent is
    ``ProjectSerializer.__init__``'s ``copy_settings_from`` narrowing).

    On **update** the field is made read-only and a supplied ``user`` is refused
    outright: reassigning an existing row onto another account is the same harvest
    through a second door, and it also silently rewrites who holds access while
    keeping the row's ``joined_at`` access evidence (#3410). Refusing rather than
    ignoring keeps a 200 from meaning two different things to the caller.
    """

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        field = self.fields.get("user")  # type: ignore[attr-defined]
        if not isinstance(field, serializers.PrimaryKeyRelatedField):
            return
        if self.instance is not None:  # type: ignore[attr-defined]
            field.read_only = True
            return
        request = self.context.get("request")  # type: ignore[attr-defined]
        actor = getattr(request, "user", None)
        if actor is not None and getattr(actor, "is_authenticated", False):
            field.queryset = reachable_membership_targets(actor, request=request)

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        # ``user`` is read-only on update, so DRF drops it silently. Surface the
        # refusal instead — a caller that asked to reassign the row must not read a
        # 200 as "done". Checked against ``initial_data`` because the field never
        # reaches ``attrs``; the body may not be a dict, so do not assume ``in`` works.
        if self.instance is not None:  # type: ignore[attr-defined]
            raw = getattr(self, "initial_data", None)
            if isinstance(raw, dict) and "user" in raw:
                raise serializers.ValidationError({"user": _USER_IMMUTABLE_ERROR})
        return super().validate(attrs)  # type: ignore[misc,no-any-return]


@extend_schema_serializer(component_name="RosterUserSummary")
class _UserSummarySerializer(serializers.ModelSerializer):  # type: ignore[type-arg]
    """Roster identity. ``email`` is null unless the roster serializer fills it (#1727).

    The field is fail-closed on its own: it cannot know which roster it is nested in,
    so only :class:`RosterEmailMixin` on the parent row may put an address in it.
    """

    email = serializers.SerializerMethodField(help_text=ROSTER_EMAIL_HELP_TEXT)

    def get_email(self, obj: Any) -> str | None:
        return None

    class Meta:
        model = User
        fields = ["id", "username", "email"]


@extend_schema_serializer(component_name="MentionGroupMember")
class _MentionGroupMemberSerializer(serializers.ModelSerializer):  # type: ignore[type-arg]
    """Member payload for a user-defined @mention group — NO email (#4578, security).

    Both the project-scoped (``UserDefinedMentionGroupReadSerializer``) and
    program-scoped (``ProgramUserDefinedMentionGroupReadSerializer``) mention
    group read serializers draw ``members`` from across a wider surface than the
    reader's own membership guarantees: a program mention-group's members are
    drawn from any project in the program (ADR-0248 §2 union), so any program
    Viewer could read a project member's email even on a project they hold no
    membership on — a leak across the program/project boundary ADR-0070 exists
    to prevent. Username is sufficient to resolve and render an @mention; email
    is dropped entirely rather than gated, since a per-reader-shared-project
    check would have to run per member on every group read.
    """

    class Meta:
        model = User
        fields = ["id", "username"]


class ProjectMembershipReadSerializer(
    RosterEmailMixin, serializers.ModelSerializer[ProjectMembership]
):
    """Response serializer — includes user_detail and role_label for list/retrieve.

    role                       — integer ordinal (canonical wire format; use for comparisons)
    role_label                 — human-readable label e.g. "Project Manager" (display only)
    joined_at                  — when this membership row was first created. Per-project access
                                 evidence, but NOT proof of uninterrupted access: re-adding a
                                 previously removed member revives their original row and keeps
                                 this date, so the span may contain one or more revoked intervals
                                 (#3410). Use reinstated_at as the discriminator — it is null iff
                                 this membership has never lapsed (#3436).
    role_changed_at            — when the role last changed, or null if unchanged since joining
    reinstated_at              — when this membership was last revived after a revoke, or null if
                                 it has never been revoked and re-added. Stamped on every revive
                                 (advances on a second revive rather than accumulating history) —
                                 the durable server-side fact that lets a caller, human or machine,
                                 tell a never-lapsed membership apart from a revived one (#3436).
    other_active_project_count — how many OTHER active (non-archived, non-deleted) projects this
                                 user belongs to, excluding the current one. A resource-load
                                 signal for the assigner (#598). The full count is shown; it is a
                                 number only and leaks no project identities.
    other_active_project_names — names of those other projects, but ONLY the ones the *requesting*
                                 user is OWNER of (visibility gate — never reveal the name of a
                                 project the requester cannot already see). Empty for non-OWNERs.
    """

    user_detail = _UserSummarySerializer(source="user", read_only=True)
    role_label = serializers.SerializerMethodField()
    other_active_project_count = serializers.SerializerMethodField()
    other_active_project_names = serializers.SerializerMethodField()

    def _roster_scope(self, instance: ProjectMembership) -> str:
        return f"project:{instance.project_id}"

    def _is_roster_admin(self, request: Any, instance: ProjectMembership) -> bool:
        role = _membership_role(request, instance.project_id)
        return role is not None and role >= Role.ADMIN

    def get_role_label(self, obj: ProjectMembership) -> str:
        """Display name for ``role`` in **project** vocabulary.

        Ordinal 400 reads "Project Admin" and 300 reads "Project Manager". The
        identically-named field on a *program* membership deliberately names the
        same two ordinals "Program Admin" and "Program Manager" — see
        ``ProgramMembershipReadSerializer.get_role_label``. One ordinal, two
        containers, two names.
        """
        return project_role_label(obj.role)

    def get_other_active_project_count(self, obj: ProjectMembership) -> int:
        # list/retrieve annotate this on the queryset (one Subquery, no N+1). create/
        # partial_update serialize a fresh, un-annotated instance — fall back to a
        # single count query there (rare, one row).
        annotated = getattr(obj, "other_active_count", None)
        if annotated is not None:
            return int(annotated)
        return (
            ProjectMembership.objects.filter(
                user_id=obj.user_id,
                is_deleted=False,
                project__is_deleted=False,
                project__is_archived=False,
            )
            .exclude(project_id=obj.project_id)
            .values("project_id")
            .distinct()
            .count()
        )

    def get_other_active_project_names(self, obj: ProjectMembership) -> list[str]:
        # Names are visibility-gated and prebuilt once per request by the viewset
        # (see ProjectMembershipViewSet._build_other_project_names_map). When the map
        # is absent (create/partial_update responses) return [] — the client re-fetches
        # the list, which carries the gated names.
        names_map: dict[Any, list[str]] = self.context.get("other_project_names_map") or {}
        return names_map.get(obj.user_id, [])

    class Meta:
        model = ProjectMembership
        fields = [
            "id",
            "server_version",
            "project",
            "user",
            "user_detail",
            "role",
            "role_label",
            "joined_at",
            "role_changed_at",
            "reinstated_at",
            "other_active_project_count",
            "other_active_project_names",
        ]
        read_only_fields = [
            "id",
            "server_version",
            "project",
            "user",
            "user_detail",
            "role_label",
            "joined_at",
            "role_changed_at",
            "reinstated_at",
            "other_active_project_count",
            "other_active_project_names",
        ]


class ProjectMembershipWriteSerializer(
    _ReachableMembershipTargetMixin, serializers.ModelSerializer[ProjectMembership]
):
    """Write serializer — accepts user and role; project is injected from URL.

    ``user`` is the stock ``auth.User`` **integer** primary key (TruePPM has no custom
    user model), and it is bounded to :func:`reachable_membership_targets` — see that
    function for who a caller may name and why. It is accepted on add only; a
    ``partial_update`` that carries it is refused (#3641).

    ``role`` is optional (ADR-0363, #157): when omitted on add, the viewset falls
    back to the project's ``default_member_role``. It remains required for a role
    *change* (``partial_update`` always sends it), and the model column stays
    non-null — the fallback is resolved before ``save``.
    """

    # Empty by construction — the mixin swaps in the caller-scoped queryset. Without a
    # request context the field resolves nobody, so it fails closed.
    user = serializers.PrimaryKeyRelatedField(
        queryset=User.objects.none(),
        error_messages={"does_not_exist": _UNREACHABLE_TARGET_ERROR},
        help_text=_TARGET_HELP_TEXT,
    )
    role = serializers.IntegerField(
        required=False,
        help_text=(
            "Optional on add — defaults to the project's default_member_role "
            "(ADR-0363). Required to change an existing member's role."
        ),
    )

    class Meta:
        model = ProjectMembership
        fields = ["user", "role"]

    def validate_role(self, value: int) -> int:
        # Role must be a valid Role ordinal.
        valid = {r.value for r in Role}
        if value not in valid:
            raise serializers.ValidationError(f"Invalid role. Choose from {sorted(valid)}.")
        return value


class ProjectMembershipUpdateSerializer(ProjectMembershipWriteSerializer):
    """PATCH body — ``role`` only.

    A separate class rather than ``read_only_fields`` on the add serializer so the
    published schema tells the truth: ``user`` is genuinely not part of an update
    body, and an integrator reading ``PatchedProjectMembershipWriteRequest`` would
    otherwise still see it advertised as writable. Sending it anyway is refused by
    the inherited ``validate`` rather than silently dropped (#3641).
    """

    class Meta(ProjectMembershipWriteSerializer.Meta):
        fields = ["role"]


class ProgramMembershipReadSerializer(
    RosterEmailMixin, serializers.ModelSerializer[ProgramMembership]
):
    """Response serializer for ProgramMembership — mirrors the project version.

    ``joined_at`` carries the same caveat as its project twin: it is the date the row
    was first created, and a revoked member who is later re-added keeps it, so the
    span may contain revoked intervals (#3410). It is not proof of uninterrupted
    access — ``reinstated_at`` is the discriminator (null iff never revoked and
    re-added, #3436).
    """

    user_detail = _UserSummarySerializer(source="user", read_only=True)
    # ``role_label`` is the *access* role's display name (Owner/Admin/…), a
    # computed mirror of the ``role`` ordinal — NOT the freeform functional title.
    # The freeform PO/PM/Tech-Lead label is the distinct ``role_title`` field
    # below (#565); the two never collide.
    role_label = serializers.SerializerMethodField()

    def _roster_scope(self, instance: ProgramMembership) -> str:
        return f"program:{instance.program_id}"

    def _is_roster_admin(self, request: Any, instance: ProgramMembership) -> bool:
        role = _program_membership_role(request, instance.program_id)
        return role is not None and role >= Role.ADMIN

    def get_role_label(self, obj: ProgramMembership) -> str:
        """Display name for ``role`` in **program** vocabulary.

        Ordinal 400 reads "Program Admin" and 300 reads "Program Manager" — the
        same names ``Program.my_role_label`` uses, from the same map. An ordinal
        outside the five OSS roles has no name and reads ``"Role <ordinal>"``.
        """
        # Why this is not ``Role.label``: the enum's labels are project-scoped, so
        # serializing through them called a *program* membership "Project Admin"
        # here while the program card called the same membership "Program Admin"
        # — one fact, two answers, and only TruePPM's own web client knew which to
        # believe (#3503). ``program_role_label`` is the one definition of that
        # vocabulary and the program card calls it too.
        #
        # The fallback covers an Enterprise custom-band ordinal (ADR-0072), which
        # the OSS edition cannot name. The field is a non-null string in the
        # published schema and the ordinal is already on the wire beside it in
        # ``role``, so echoing it degrades rather than borrowing a neighbouring
        # role's name — and rather than the ``ValueError`` this used to raise,
        # which DRF does not convert and which 500'd the whole response.
        return program_role_label(obj.role) or f"Role {obj.role}"

    class Meta:
        model = ProgramMembership
        fields = [
            "id",
            "server_version",
            "program",
            "user",
            "user_detail",
            "role",
            "role_label",
            "role_title",
            "joined_at",
            "role_changed_at",
            "reinstated_at",
        ]
        read_only_fields = [
            "id",
            "server_version",
            "program",
            "user",
            "user_detail",
            "role_label",
            "joined_at",
            "role_changed_at",
            "reinstated_at",
        ]


class ProgramMembershipWriteSerializer(
    _ReachableMembershipTargetMixin, serializers.ModelSerializer[ProgramMembership]
):
    """Write serializer — accepts user, role, and the freeform role_title.

    ``user`` is the stock ``auth.User`` **integer** primary key, bounded to
    :func:`reachable_membership_targets` on add and refused entirely on
    ``partial_update`` (#3641) — the project twin carries the same constraint for the
    same reason.

    ``program`` is injected from the URL. ``role_title`` (#565) is optional; the
    view gates *who* may set it (a role change stays Owner-only, while a
    role_title-only PATCH is allowed at Admin+).
    """

    # Empty by construction — see the project twin.
    user = serializers.PrimaryKeyRelatedField(
        queryset=User.objects.none(),
        error_messages={"does_not_exist": _UNREACHABLE_TARGET_ERROR},
        help_text=_TARGET_HELP_TEXT,
    )

    class Meta:
        model = ProgramMembership
        fields = ["user", "role", "role_title"]

    def validate_role(self, value: int) -> int:
        valid = {r.value for r in Role}
        if value not in valid:
            raise serializers.ValidationError(f"Invalid role. Choose from {sorted(valid)}.")
        return value

    def validate_role_title(self, value: str | None) -> str:
        # Collapse whitespace-only / empty submissions to "" so "unset" is a single
        # canonical state (empty string, never NULL — per the model's DJ001 default).
        return (value or "").strip()


class ProgramMembershipUpdateSerializer(ProgramMembershipWriteSerializer):
    """PATCH body — ``role`` and ``role_title`` only; see the project twin for why."""

    class Meta(ProgramMembershipWriteSerializer.Meta):
        fields = ["role", "role_title"]


class UserDefinedMentionGroupReadSerializer(serializers.ModelSerializer[UserDefinedMentionGroup]):
    """Response serializer for a user-defined @mention group (ADR-0212, #515).

    ``members`` is the curated member set (display-name-only — see
    ``_MentionGroupMemberSerializer``, #4578); ``member_count`` is a convenience
    for the list UI. ``muted_by_me`` reflects whether the *requesting* user has
    muted this group — the per-user override that suppresses its mentions for
    them.
    """

    members = _MentionGroupMemberSerializer(many=True, read_only=True)
    member_count = serializers.SerializerMethodField()
    muted_by_me = serializers.SerializerMethodField()

    def get_member_count(self, obj: UserDefinedMentionGroup) -> int:
        # `members` is already prefetched by the viewset (it also backs the
        # ``members`` field), so counting the loaded rows in Python is free. A
        # DB-side ``.count()`` here would be a wasted round trip, not a saving.
        members = obj.members.all()
        return len(members)

    def get_muted_by_me(self, obj: UserDefinedMentionGroup) -> bool:
        user = getattr(self.context.get("request"), "user", None)
        if user is None or not getattr(user, "is_authenticated", False):
            return False
        # muted_by is prefetched by the viewset.
        return any(m.pk == user.pk for m in obj.muted_by.all())

    class Meta:
        model = UserDefinedMentionGroup
        fields = [
            "id",
            "server_version",
            "project",
            "name",
            "description",
            "email_default_on",
            "members",
            "member_count",
            "muted_by_me",
        ]
        read_only_fields = fields


def _validated_mention_group_name(value: str) -> str:
    """Normalize and validate a @mention group name, shared by the project- and
    program-scoped write serializers (#3903) — everything except the per-scope
    uniqueness check, which needs each serializer's own queryset/context.
    """
    # Accept a leading @ from the client for convenience; store without it.
    name = value.strip().lstrip("@").strip()
    if not name:
        raise serializers.ValidationError("Group name cannot be empty.")
    if len(name) > 32:
        raise serializers.ValidationError("Group name must be 32 characters or fewer.")
    if not _GROUP_NAME_RE.match(name):
        raise serializers.ValidationError(
            "Group name may only contain letters, digits, and the characters . _ -"
        )
    # An auto-group name (@admins, @scrum-team, @program-pms, …) must never
    # be shadowed — project- and program-scoped keys alike.
    if name.lower() in ALL_AUTO_GROUP_KEYS:
        raise serializers.ValidationError(
            f"'@{name}' is a reserved automatic group and cannot be used."
        )
    return name


class UserDefinedMentionGroupWriteSerializer(serializers.ModelSerializer[UserDefinedMentionGroup]):
    """Write serializer for create/rename/edit — ``project`` is injected from URL.

    Membership and mute are managed through dedicated viewset actions (different
    RBAC), so this serializer covers only the group's own attributes.
    """

    class Meta:
        model = UserDefinedMentionGroup
        fields = ["name", "description", "email_default_on"]

    def validate_name(self, value: str) -> str:
        name = _validated_mention_group_name(value)
        # Case-insensitive project-uniqueness (the DB constraint is the backstop;
        # this returns a friendly field error instead of a 500 on the race loser).
        project_id = str(self.context.get("project_id"))
        qs = UserDefinedMentionGroup.objects.filter(
            project_id=project_id, name__iexact=name, is_deleted=False
        )
        if self.instance is not None:
            qs = qs.exclude(pk=self.instance.pk)
        if qs.exists():
            raise serializers.ValidationError(
                f"A group named '@{name}' already exists in this project."
            )
        return name

    def validate_description(self, value: str | None) -> str:
        return (value or "").strip()


class ProgramUserDefinedMentionGroupReadSerializer(
    serializers.ModelSerializer[ProgramUserDefinedMentionGroup]
):
    """Response serializer for a program-scoped @mention group (ADR-0248, #516).

    The program-scoped mirror of :class:`UserDefinedMentionGroupReadSerializer`.
    ``members`` is the curated member set, drawn from across the program's
    projects and display-name-only (no email — see
    ``_MentionGroupMemberSerializer``, #4578): a program Viewer reading this
    list is not necessarily a member of every project a listed member actually
    belongs to, so email here would cross the ADR-0070 program/project
    visibility boundary. ``member_count`` is a list-UI convenience;
    ``muted_by_me`` reflects whether the *requesting* user has muted this group.
    """

    members = _MentionGroupMemberSerializer(many=True, read_only=True)
    member_count = serializers.SerializerMethodField()
    muted_by_me = serializers.SerializerMethodField()

    def get_member_count(self, obj: ProgramUserDefinedMentionGroup) -> int:
        # members is prefetched by the viewset (it also backs the members field),
        # so counting the loaded rows in Python is free (no extra round trip).
        members = obj.members.all()
        return len(members)

    def get_muted_by_me(self, obj: ProgramUserDefinedMentionGroup) -> bool:
        user = getattr(self.context.get("request"), "user", None)
        if user is None or not getattr(user, "is_authenticated", False):
            return False
        # muted_by is prefetched by the viewset.
        return any(m.pk == user.pk for m in obj.muted_by.all())

    class Meta:
        model = ProgramUserDefinedMentionGroup
        fields = [
            "id",
            "server_version",
            "program",
            "name",
            "description",
            "email_default_on",
            "members",
            "member_count",
            "muted_by_me",
        ]
        read_only_fields = fields


class ProgramUserDefinedMentionGroupWriteSerializer(
    serializers.ModelSerializer[ProgramUserDefinedMentionGroup]
):
    """Write serializer for program-group create/rename/edit — ``program`` from URL.

    Membership and mute are managed through dedicated viewset actions (different
    RBAC), so this serializer covers only the group's own attributes.
    """

    class Meta:
        model = ProgramUserDefinedMentionGroup
        fields = ["name", "description", "email_default_on"]

    def validate_name(self, value: str) -> str:
        name = _validated_mention_group_name(value)
        # Case-insensitive program-uniqueness (the DB constraint is the backstop;
        # this returns a friendly field error instead of a 500 on the race loser).
        program_id = str(self.context.get("program_id"))
        qs = ProgramUserDefinedMentionGroup.objects.filter(
            program_id=program_id, name__iexact=name, is_deleted=False
        )
        if self.instance is not None:
            qs = qs.exclude(pk=self.instance.pk)
        if qs.exists():
            raise serializers.ValidationError(
                f"A group named '@{name}' already exists in this program."
            )
        return name

    def validate_description(self, value: str | None) -> str:
        return (value or "").strip()


class ExternalStakeholderSerializer(serializers.ModelSerializer[ExternalStakeholder]):
    """CRUD serializer for a program's external stakeholder registry (#1658, ADR-0264).

    ``created_by`` is the adder's integer user PK (the wire meaning it has on every
    other schema) and ``created_by_name`` their display name, never the raw user row;
    ``program`` comes from the URL and is never accepted from the body (IDOR-safe —
    the viewset scopes and stamps it). Case-insensitive per-program email uniqueness
    is validated here so the client gets a friendly field error instead of the DB
    constraint's 500 on the race loser.
    """

    created_by_name = serializers.SerializerMethodField()

    class Meta:
        model = ExternalStakeholder
        fields = [
            "id",
            "name",
            "email",
            "note",
            "created_by",
            "created_by_name",
            "created_at",
            "updated_at",
        ]
        read_only_fields = ["id", "created_by", "created_by_name", "created_at", "updated_at"]

    @extend_schema_field(serializers.CharField(allow_null=True))
    def get_created_by_name(self, obj: ExternalStakeholder) -> str | None:
        user = obj.created_by
        if user is None:
            return None
        return display_name_for(user.first_name, user.last_name, user.username)

    def validate_name(self, value: str) -> str:
        name = value.strip()
        if not name:
            raise serializers.ValidationError("Name cannot be empty.")
        return name

    def validate_note(self, value: str | None) -> str:
        return (value or "").strip()

    def validate_email(self, value: str) -> str:
        email = value.strip()
        # Case-insensitive per-program uniqueness across LIVE rows (the DB
        # constraint is the backstop; this returns a friendly 400 on the race loser
        # and on the common re-add-of-existing case).
        #
        # `LOWER(email) = LOWER(%s)`, deliberately not `email__iexact` (#3541).
        # `iexact` compiles to `UPPER(email::text) = UPPER(%s)`, and the only index
        # on this column is the partial unique constraint on `(program, Lower("email"))`
        # — so `iexact` could never use it: the query was served by the `program_id`
        # index and filtered `email` afterwards, row by row within the program. Realigning the query
        # to the constraint's own expression was chosen over adding a second, UPPER
        # index: it needs no migration, and it makes this friendly check agree with
        # the constraint it fronts by construction (the two case-folds differ on a
        # few non-ASCII characters, and the constraint's is the one that decides).
        # `Lower(Value(...))` folds the input in PostgreSQL rather than Python's
        # `str.lower()` for the same reason.
        program_id = str(self.context.get("program_id"))
        qs = ExternalStakeholder.objects.alias(email_lower=Lower("email")).filter(
            program_id=program_id, email_lower=Lower(Value(email)), is_deleted=False
        )
        if self.instance is not None:
            qs = qs.exclude(pk=self.instance.pk)
        if qs.exists():
            raise serializers.ValidationError(
                "A stakeholder with this email already exists in this program."
            )
        return email


def _user_display_name(obj: Any) -> str:
    """First + last name, falling back to ``username`` when both name fields
    are blank — shared by every serializer that surfaces a user's display
    name (#3903)."""
    name = f"{obj.first_name} {obj.last_name}".strip()
    return name if name else obj.username


def _user_initials(obj: Any) -> str:
    """Up to two initials from first/last name, falling back to the first two
    characters of ``username`` when both name fields are blank (#3903)."""
    parts: list[str] = []
    if obj.first_name:
        parts.append(obj.first_name[0].upper())
    if obj.last_name:
        parts.append(obj.last_name[0].upper())
    if parts:
        return "".join(parts[:2])
    return str(obj.username[:2].upper())


class UserSearchResultSerializer(serializers.Serializer[Any]):
    """Read-only serializer for GET /api/v1/users/search/ results (ADR-0061).

    Deliberately omits ``email`` (#815): returning it let any authenticated caller
    paginate the typeahead to harvest every user's email. Identity for the invite
    typeahead is carried by username + display_name + initials; the endpoint still
    *matches* on email so invite-by-email works, but never echoes the value back.
    """

    id = serializers.CharField()
    username = serializers.CharField()
    display_name = serializers.SerializerMethodField()
    initials = serializers.SerializerMethodField()

    def get_display_name(self, obj: Any) -> str:
        return _user_display_name(obj)

    def get_initials(self, obj: Any) -> str:
        return _user_initials(obj)


class TokenPostureSerializer(serializers.Serializer[Any]):
    """Nested shape of ``MeSerializer.token`` — schema-only, never instantiated
    directly (``MeSerializer.get_token`` returns a plain dict; this class only gives
    ``extend_schema_field`` something faithful to point at, per #2938).
    """

    scopes = serializers.ListField(
        child=serializers.CharField(), help_text="Scopes this token carries, e.g. ['mcp:read']."
    )
    is_agent = serializers.BooleanField(
        help_text="Whether trueppm_api.apps.projects.models.is_agent_token() treats this "
        "token as MCP/agent traffic — false for a legacy:full personal access token, "
        "which the operator kill switch and team opt-out do not govern."
    )


#: ``get_profile_prefs``' row: (default_landing, hidden_views, role_context,
#: timezone, date_format, home_override, getting_started_dismissed,
#: shell_change_notice_pending, view_badges).
_ProfilePrefs = tuple[str, list[str], str, str, str, str | None, bool, bool, bool]


class MeSerializer(serializers.Serializer[Any]):
    """Read-only serializer for GET /api/v1/auth/me/."""

    # The user PK is an integer AutoField (django.contrib.auth.models.User), but
    # this endpoint has always emitted it as a decimal STRING ("5"): the field was
    # declared ``UUIDField``, whose ``to_representation`` is a bare ``str(value)``,
    # so the wire value was a string while the schema advertised ``format: uuid``
    # — a claim no value ever satisfied (#2633). The string encoding is kept on
    # purpose: every client keys on it (the web ``CurrentUser.id``, trueppm-mcp's
    # whoami, per-user localStorage keys), and the comment/mention author payloads
    # use the same string form, so flipping it to a number would silently break
    # each ``===`` against those. Declared as what it is, so the schema stops
    # lying; integer FKs elsewhere are compared to it via the web's ``isSameUser``.
    id = serializers.CharField(read_only=True)
    username = serializers.CharField()
    display_name = serializers.SerializerMethodField()
    initials = serializers.SerializerMethodField()
    email = serializers.EmailField()
    # Contributor-tier role signal (#855/#856). The web client gates the admin
    # settings nav and the "Signal-only" notification default on this, instead of
    # re-deriving "am I an admin anywhere" by fanning out per-project membership
    # calls. API-first: the tier verdict is a server fact, MCP-reachable.
    #   - max_project_role: highest project Role ordinal across the user's
    #     memberships (null if they belong to no projects).
    #   - workspace_role: the user's *effective* WorkspaceRole ordinal — an
    #     explicit membership if present, else the implicit role every
    #     authenticated user holds (OWNER for a Django superuser bootstrapping a
    #     fresh install, else MEMBER); null only for a deactivated membership.
    #     Resolved by workspace.permissions.workspace_role_for_user so this signal
    #     can never drift from what workspace RBAC actually enforces.
    #   - can_access_admin_settings: true iff Admin+ in any project OR Admin+ at
    #     the workspace (the implicit superuser OWNER counts) — the single boolean
    #     the settings shell gates on.
    #   - is_workspace_operator: true iff this user is the install operator
    #     (Django superuser) — the SAME predicate access.permissions.is_workspace_
    #     operator() uses to gate IsWorkspaceOperator-protected endpoints (mail
    #     transport, dead-letter queue, the observability app's System Health /
    #     Prometheus / retention / telemetry views, #4009). Deliberately narrower
    #     than can_access_admin_settings, which also passes any project Admin —
    #     a population IsWorkspaceOperator refuses. Added so client code that
    #     fetches an operator-only endpoint can gate on the matching signal
    #     instead of can_access_admin_settings, whose broader population was
    #     producing a guaranteed 403 for every Project Admin polling
    #     /health/system/ from RateLimitDisabledBanner (#4219).
    max_project_role = serializers.SerializerMethodField()
    workspace_role = serializers.SerializerMethodField()
    can_access_admin_settings = serializers.SerializerMethodField()
    onboarding_required = serializers.SerializerMethodField()
    is_workspace_operator = serializers.SerializerMethodField()
    # Role-based app front door (ADR-0129). The web router reads these and
    # navigates — it holds no role→surface policy itself. API-first: the
    # destination is a server fact, identical for web, mobile, and MCP clients.
    #   - default_landing: the user's stored preference ("auto" if unset).
    #   - landing: {intent, path, resolved_by} — the resolved front door — plus
    #     the shell-v2 {home, home_program}, which the default layout reads (ADR-1774).
    #     The previous layout reads only intent/path, so the two added keys change
    #     nothing there.
    default_landing = serializers.SerializerMethodField()
    landing = serializers.SerializerMethodField()
    # Per-user nav visibility (ADR-0139). The web shell reads this to hide the
    # view tabs the user opted out of; it is a global per-user list, layered on
    # top of the per-project methodology preset client-side. API-first: the
    # hidden set is a server fact, identical for web, mobile, and MCP clients.
    hidden_views = serializers.SerializerMethodField()
    view_badges = serializers.SerializerMethodField()
    # Active role-context "lens" (#412, ADR-0162). A presentation-only preference
    # the web shell reads to pick a dual-hat user's default project view and the
    # view-tab emphasis ("pm" / "scrum_master" / "unified"; "unified" if unset).
    # It NEVER gates access — RBAC remains the sole authority; this is read here
    # only so the lens can be reflected without a flash of the wrong view.
    role_context = serializers.SerializerMethodField()
    # Account-wide Do-Not-Disturb (#1707, ADR-0292). Read-only projection so the
    # web current-user query carries the DND state and the bell reflects it with no
    # extra request; the authoritative read/write surface is
    # /api/v1/me/notification-settings/. Non-creating on this hot GET path — the
    # absence of a settings row reads as DND off.
    dnd_enabled = serializers.SerializerMethodField()
    # Personal display frame (#1953, ADR-0410). Read-only projections the web client
    # reads to render timestamps/dates in the viewer's frame. API-first: these are
    # server facts (identical for web, mobile, MCP) but purely presentational — the
    # API itself always emits aware-UTC ISO-8601; an agent ignores them.
    #   - timezone: IANA zone for instant timestamps, or "auto" (browser zone).
    #   - date_format: style for all displayed dates ("auto"/"iso"/"us"/"eu").
    timezone = serializers.SerializerMethodField()
    date_format = serializers.SerializerMethodField()
    # Getting-started checklist dismissal (#1413 D6). Read here so the shell knows
    # on first paint whether to mount the checklist, with no second request; written
    # through PATCH /auth/me/profile/.
    getting_started_dismissed = serializers.SerializerMethodField()
    # The one-time "what moved" notice of shell v2 is still to be dismissed. Here for the
    # same first-paint reason; cleared through PATCH /auth/me/profile/.
    shell_change_notice_pending = serializers.SerializerMethodField()
    # Caller's own credential posture (#2938). ``is_agent_token()`` decides on every
    # request whether the caller is governed by the MCP control layer (kill switch,
    # team opt-out, row filtering) but reports it nowhere — so a member who points
    # trueppm-mcp at a personal legacy:full token has no way to learn the switches
    # they think are protecting them do not apply. This is the fix: the one endpoint
    # the MCP client already calls at boot (verify_auth) now echoes the caller's own
    # scopes and agent posture. Disclosing it leaks nothing — it is the caller's own
    # credential. Null for a session/JWT caller, which carries no token at all.
    token = serializers.SerializerMethodField()
    # The caller's own Rate editor grant (ADR-1462), or null. Lets a client show the
    # rate screens to a holder, who cannot read the admin-only grant list, and say who
    # gave the grant and when. Null for a token caller: grants are human-only.
    rate_editor_grant = serializers.SerializerMethodField()

    def get_max_project_role(self, obj: Any) -> int | None:
        # Memoized: get_can_access_admin_settings also needs this, so without the
        # cache /auth/me would run the same aggregate twice per response.
        if not hasattr(self, "_max_project_role"):
            from django.db.models import Max

            value = ProjectMembership.objects.filter(
                user=obj, is_deleted=False, project__is_deleted=False
            ).aggregate(_max=Max("role"))["_max"]
            self._max_project_role: int | None = int(value) if value is not None else None
        return self._max_project_role

    def get_workspace_role(self, obj: Any) -> int | None:
        # Memoized: get_can_access_admin_settings also reads this. Delegates to the
        # canonical resolver so the superuser-bootstrap and deactivated-status
        # rules match what workspace RBAC enforces (no shadow copy — ADR-0087 §6).
        if not hasattr(self, "_workspace_role"):
            from trueppm_api.apps.workspace.permissions import workspace_role_for_user

            self._workspace_role: int | None = workspace_role_for_user(obj)
        return self._workspace_role

    def get_can_access_admin_settings(self, obj: Any) -> bool:
        from trueppm_api.apps.workspace.models import WorkspaceRole

        proj = self.get_max_project_role(obj)
        ws = self.get_workspace_role(obj)
        return (proj is not None and proj >= Role.ADMIN) or (
            ws is not None and ws >= WorkspaceRole.ADMIN
        )

    def get_onboarding_required(self, obj: Any) -> bool:
        """True only for a workspace ADMIN+ while first-run setup is ``pending``.

        Derived server-side so the web client never re-derives it; a member or viewer
        is never told setup exists.
        """
        from trueppm_api.apps.workspace.models import OnboardingState, Workspace, WorkspaceRole

        ws = self.get_workspace_role(obj)
        if ws is None or ws < WorkspaceRole.ADMIN:
            return False
        return Workspace.load().onboarding_state == OnboardingState.PENDING

    def get_is_workspace_operator(self, obj: Any) -> bool:
        return _is_workspace_operator(obj)

    def _prefs(self, obj: Any) -> _ProfilePrefs:
        # Memoized single read of (default_landing, hidden_views, role_context,
        # timezone, date_format): every pref getter needs a UserProfile column, so
        # reading them in one .only() query keeps /auth/me at one profile read
        # regardless of how many fields consume it.
        if not hasattr(self, "_prefs_cache"):
            from trueppm_api.apps.profiles.services import get_profile_prefs

            self._prefs_cache: _ProfilePrefs = get_profile_prefs(obj)
        return self._prefs_cache

    def get_default_landing(self, obj: Any) -> str:
        return self._prefs(obj)[0]

    def get_view_badges(self, obj: Any) -> bool:
        return self._prefs(obj)[8]

    @extend_schema_field(
        inline_serializer(
            "Landing",
            {
                "intent": serializers.CharField(),
                "path": serializers.CharField(),
                "resolved_by": serializers.CharField(),
                "home": serializers.ChoiceField(
                    choices=[
                        ("contributor", "Contributor"),
                        ("pm", "PM / Delivery Manager"),
                        ("rm", "Resource Manager"),
                        ("exec", "Executive"),
                    ],
                    help_text="Shell-v2 home (shell v2). The v1 shell ignores it.",
                ),
                "home_program": inline_serializer(
                    "LandingHomeProgram",
                    {
                        "id": serializers.CharField(),
                        "code": serializers.CharField(),
                        "name": serializers.CharField(),
                    },
                    allow_null=True,
                    help_text="The program the Executive home opens on; null unless "
                    "home is 'exec' and the user belongs to a program.",
                ),
            },
        )
    )
    def get_landing(self, obj: Any) -> dict[str, Any]:
        from trueppm_api.apps.profiles.services import resolve_home, resolve_landing

        # Reuse the already-computed preference and max project role so the
        # resolver doesn't re-query UserProfile / re-aggregate Max(role) — both
        # are memoized above and computed for sibling fields on this same request.
        landing = resolve_landing(
            obj,
            pref=self.get_default_landing(obj),
            max_role=self.get_max_project_role(obj),
        )
        home = resolve_home(
            obj,
            landing,
            home_override=self._prefs(obj)[5],
            max_role=self.get_max_project_role(obj),
        )
        return {
            "intent": landing.intent,
            "path": landing.path,
            "resolved_by": landing.resolved_by,
            "home": home.home,
            "home_program": home.program,
        }

    @extend_schema_field(HIDDEN_VIEWS_DEPRECATED_SCHEMA)
    def get_hidden_views(self, obj: Any) -> list[str]:
        return self._prefs(obj)[1]

    # Reuse the model's own choices (not a hardcoded copy) so this enum is
    # byte-identical to UserProfileSerializer.role_context — drf-spectacular then
    # collapses both into one shared ``RoleContextEnum`` component instead of
    # emitting divergent ``MeRoleContextEnum`` / ``UserProfileRoleContextEnum``
    # duplicates for the same pm/scrum_master/unified set.
    @extend_schema_field(serializers.ChoiceField(choices=RoleContext.choices))
    def get_role_context(self, obj: Any) -> str:
        return self._prefs(obj)[2]

    @extend_schema_field(serializers.CharField())
    def get_timezone(self, obj: Any) -> str:
        return self._prefs(obj)[3]

    # Reuse the model's own choices (not a hardcoded copy) so drf-spectacular
    # collapses this and UserProfileSerializer.date_format into one shared
    # ``DateFormatEnum`` component instead of divergent Me/UserProfile duplicates.
    @extend_schema_field(serializers.ChoiceField(choices=DateFormat.choices))
    def get_date_format(self, obj: Any) -> str:
        return self._prefs(obj)[4]

    @extend_schema_field(serializers.BooleanField())
    def get_getting_started_dismissed(self, obj: Any) -> bool:
        return self._prefs(obj)[6]

    @extend_schema_field(serializers.BooleanField())
    def get_shell_change_notice_pending(self, obj: Any) -> bool:
        # The read-only demo shares one account between strangers, none of whom used the
        # previous shell, and refuses the write that would dismiss the notice.
        return self._prefs(obj)[7] and not getattr(settings, "DEMO_READ_ONLY", False)

    @extend_schema_field(serializers.BooleanField())
    def get_dnd_enabled(self, obj: Any) -> bool:
        from trueppm_api.apps.notifications.models import UserNotificationSettings

        return (
            UserNotificationSettings.objects.filter(user=obj)
            .values_list("dnd_enabled", flat=True)
            .first()
            or False
        )

    @extend_schema_field(TokenPostureSerializer(allow_null=True))
    def get_token(self, obj: Any) -> dict[str, Any] | None:
        from trueppm_api.apps.projects.models import ApiToken, is_agent_token

        request = self.context.get("request")
        auth = getattr(request, "auth", None) if request is not None else None
        if not isinstance(auth, ApiToken):
            return None
        return {"scopes": list(auth.scopes or []), "is_agent": is_agent_token(auth)}

    @extend_schema_field(
        inline_serializer(
            "MyRateEditorGrant",
            {
                "scope_all": serializers.BooleanField(),
                "granted_by_name": serializers.CharField(allow_null=True),
                "granted_at": serializers.DateTimeField(),
            },
            allow_null=True,
        )
    )
    def get_rate_editor_grant(self, obj: Any) -> dict[str, Any] | None:
        from trueppm_api.apps.access.models import RateEditorGrant
        from trueppm_api.apps.workspace.permissions import is_rate_editor

        request = self.context.get("request")
        if request is None or not is_rate_editor(request):
            return None
        grant = RateEditorGrant.objects.select_related("granted_by").filter(user=obj).first()
        if grant is None:
            return None
        by = grant.granted_by
        return {
            "scope_all": grant.scope_all,
            "granted_by_name": _user_display_name(by) if by else None,
            "granted_at": grant.granted_at,
        }

    def get_display_name(self, obj: Any) -> str:
        return _user_display_name(obj)

    def get_initials(self, obj: Any) -> str:
        return _user_initials(obj)
