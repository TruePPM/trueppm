"""Serializers for the teams app (ADR-0078 §E)."""

from __future__ import annotations

from typing import Any

from django.contrib.auth import get_user_model
from drf_spectacular.utils import extend_schema_serializer
from rest_framework import serializers

from trueppm_api.apps.access.serializers import ROSTER_EMAIL_HELP_TEXT, RosterEmailMixin
from trueppm_api.apps.teams.models import Team, TeamMembership, TeamRole
from trueppm_api.apps.teams.services import live_project_membership_exists

User = get_user_model()


@extend_schema_serializer(component_name="TeamUserSummary")
class _TeamUserSummarySerializer(serializers.ModelSerializer):  # type: ignore[type-arg]
    """Roster identity. ``email`` is null unless the roster row fills it (#1727)."""

    email = serializers.SerializerMethodField(help_text=ROSTER_EMAIL_HELP_TEXT)

    def get_email(self, obj: Any) -> str | None:
        return None

    class Meta:
        model = User
        fields = ["id", "username", "email"]


class TeamSerializer(serializers.ModelSerializer[Team]):
    """Read serializer for a team. ``member_count`` drives the roster header."""

    member_count = serializers.SerializerMethodField()

    class Meta:
        model = Team
        fields = [
            "id",
            "project",
            "name",
            "short_id",
            "description",
            "is_default",
            "member_count",
            "server_version",
        ]
        read_only_fields = fields

    def get_member_count(self, obj: Team) -> int:
        # Prefer a prefetched/annotated count when present to avoid an N+1 on lists.
        annotated = getattr(obj, "member_count_annotated", None)
        if annotated is not None:
            return int(annotated)
        # Unreachable from any route today (TeamViewSet.list() always sets the
        # annotation above), but flooring here too (#3511) means a future caller
        # that serializes a bare Team instance can't silently reintroduce the
        # revoked-member-counts-toward-the-total defect this fallback used to
        # carry — the same floor as TeamViewSet.get_queryset() and the facet /
        # voter-roster seams in services.py, restated once rather than per caller.
        return (
            obj.memberships.filter(is_deleted=False)
            .filter(live_project_membership_exists(live_project_only=False))
            .count()
        )


class TeamMembershipReadSerializer(RosterEmailMixin, serializers.ModelSerializer[TeamMembership]):
    """Roster row: identity plus the role and the two facet flags."""

    user_detail = _TeamUserSummarySerializer(source="user", read_only=True)
    role_label = serializers.CharField(source="get_role_display", read_only=True)

    def _roster_scope(self, instance: TeamMembership) -> str:
        return f"team:{instance.team_id}"

    def _is_roster_admin(self, request: Any, instance: TeamMembership) -> bool:
        # Same floor as the roster queryset: a revoked project member's mirrored
        # team row must not keep conferring team-Admin visibility.
        return (
            TeamMembership.objects.filter(
                team_id=instance.team_id,
                user_id=request.user.pk,
                role=TeamRole.ADMIN,
                is_deleted=False,
            )
            .filter(live_project_membership_exists(live_project_only=False))
            .exists()
        )

    class Meta:
        model = TeamMembership
        fields = [
            "id",
            "team",
            "user",
            "user_detail",
            "role",
            "role_label",
            "is_scrum_master",
            "is_product_owner",
            "created_at",
            "server_version",
        ]
        read_only_fields = fields


class TeamMembershipWriteSerializer(serializers.ModelSerializer[TeamMembership]):
    """Write serializer for role and facet assignment (PATCH only in 0.3).

    All three fields are optional so a partial update can flip a single facet
    without re-sending the role. The single-holder reassignment for the facets is
    applied in the viewset inside the write transaction, not here, because it
    mutates *other* rows.
    """

    role = serializers.ChoiceField(choices=TeamRole.choices, required=False)
    is_scrum_master = serializers.BooleanField(required=False)
    is_product_owner = serializers.BooleanField(required=False)

    class Meta:
        model = TeamMembership
        fields = ["role", "is_scrum_master", "is_product_owner"]
