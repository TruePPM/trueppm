"""The non-human resource profile: the review limit, and what an agent link may point at.

One home for the verdict so every read that publishes it agrees. Which field applies to
which kind is in ``profile_rules``.
"""

from __future__ import annotations

from decimal import ROUND_HALF_UP, Decimal
from typing import TYPE_CHECKING, Any

from django.db import models
from django.db.models import Q
from django.utils import timezone
from rest_framework import serializers

from trueppm_api.apps.projects.models import FULL_SCOPE_ALIASES, SCOPE_MCP_READ, ApiToken
from trueppm_api.apps.resources.models import Resource, ResourceTaskKind
from trueppm_api.apps.resources.profile_rules import NON_HUMAN_KINDS
from trueppm_api.core.schema_fields import DecimalStringField

if TYPE_CHECKING:
    from django.db.models import QuerySet

_MINUTES_PER_HOUR = 60
_CENT = Decimal("0.01")


def linkable_agents(current: Any = None) -> QuerySet[ApiToken]:
    """The agents a resource may link to: the live ones the Agents page lists.

    The same set as ``apps.agents.control.agent_tokens``, which this app may not import
    (layering); a test holds the two together. ``current`` keeps the stored link valid, so
    echoing a resource back after its agent's token expired is not refused.
    """
    live = (
        Q(owner__isnull=False, is_deleted=False, revoked_at__isnull=True)
        & Q(scopes__contains=[SCOPE_MCP_READ])
        & (Q(expires_at__isnull=True) | Q(expires_at__gt=timezone.now()))
        & ~Q(scopes__overlap=list(FULL_SCOPE_ALIASES))
    )
    return ApiToken.objects.filter(live | Q(pk=current) if current is not None else live)


class ReviewLimitStatus(models.TextChoices):
    """Whether human review, not the resource, sets the pace."""

    REVIEW_BOUND = "review_bound", "Review-bound"
    NOT_REVIEW_BOUND = "not_review_bound", "Not review-bound"
    NOT_COMPUTABLE = "not_computable", "Not computable"


class ReviewLimitReason(models.TextChoices):
    """The first missing input behind ``not_computable``."""

    NO_THROUGHPUT = "no_throughput", "No throughput set"
    NO_REVIEW_MINUTES = "no_review_minutes", "No review time per unit set"
    NO_REVIEW_HOURS = "no_review_hours", "No review hours per day set"


class ReviewLimitSerializer(serializers.Serializer[dict[str, Any]]):
    """Whether review limits a non-human resource, its effective rate, and the inputs.

    Built from what was entered on the resource. It measures no person's work.
    """

    status = serializers.ChoiceField(choices=ReviewLimitStatus.choices)
    reason = serializers.ChoiceField(
        choices=ReviewLimitReason.choices,
        allow_null=True,
        help_text="The input that is missing when `status` is `not_computable`, else null.",
    )
    throughput = DecimalStringField(allow_null=True, help_text="Units per working day at 100%.")
    review_hours_per_day = DecimalStringField(allow_null=True)
    review_minutes_per_unit = DecimalStringField(allow_null=True)
    review_rate = DecimalStringField(
        allow_null=True,
        help_text=(
            "Units a day the review hours can clear: `review_hours_per_day` x 60 / "
            "`review_minutes_per_unit`. Null when not computable, or when a unit needs no "
            "review (0 minutes)."
        ),
    )
    effective_rate = DecimalStringField(
        allow_null=True,
        help_text="The lower of `throughput` and `review_rate`. Null when not computable.",
    )


def _text(value: Decimal | None) -> str | None:
    return None if value is None else str(Decimal(value).quantize(_CENT, ROUND_HALF_UP))


def review_limit(
    resource: Resource, task_kind: ResourceTaskKind | None = None
) -> dict[str, Any] | None:
    """The review verdict for one resource; ``None`` for a person.

    With ``task_kind``, the verdict for a day spent only on that kind of task: its own
    throughput and review minutes where it has them, the resource's where it does not. The
    review hours are always the resource's whole day, so the verdicts of two kinds are
    alternatives and do not add up.

    A missing input makes the verdict not computable rather than assumed: only the team
    knows how long one unit takes to review. An explicit 0 minutes means "needs no review",
    which is a stated fact and so is computable without any review hours.

    The hours are the ones stated for this resource. A reviewer named on three resources
    has three separate figures here; they are not summed, because a total per reviewer
    would be a load figure about a person that nobody agreed to publish.
    """
    if resource.resource_kind not in NON_HUMAN_KINDS:
        return None
    throughput = resource.throughput
    hours = resource.review_hours_per_day
    minutes = resource.review_minutes_per_unit
    if task_kind is not None:
        if task_kind.throughput is not None:
            throughput = task_kind.throughput
        if task_kind.review_minutes_per_unit is not None:
            minutes = task_kind.review_minutes_per_unit
    review_rate: Decimal | None = None
    effective: Decimal | None = None
    reason: ReviewLimitReason | None = None
    status = ReviewLimitStatus.NOT_COMPUTABLE
    if throughput is None:
        reason = ReviewLimitReason.NO_THROUGHPUT
    elif minutes is None:
        reason = ReviewLimitReason.NO_REVIEW_MINUTES
    elif minutes == 0:
        status, effective = ReviewLimitStatus.NOT_REVIEW_BOUND, throughput
    elif hours is None:
        reason = ReviewLimitReason.NO_REVIEW_HOURS
    else:
        review_rate = Decimal(hours) * _MINUTES_PER_HOUR / Decimal(minutes)
        # Compared before rounding: two rates that print alike can still differ.
        bound = review_rate < throughput
        status = ReviewLimitStatus.REVIEW_BOUND if bound else ReviewLimitStatus.NOT_REVIEW_BOUND
        effective = review_rate if bound else throughput
    return {
        "status": status.value,
        "reason": reason.value if reason is not None else None,
        "throughput": _text(throughput),
        "review_hours_per_day": _text(hours),
        "review_minutes_per_unit": _text(minutes),
        "review_rate": _text(review_rate),
        "effective_rate": _text(effective),
    }
