"""``POST /projects/<pk>/schedule/whatif/``: the schedule drag verdict (ADR-1485 D2, D10.1)."""

from __future__ import annotations

from datetime import date
from typing import Any, ClassVar

from django.core.cache import cache
from django.shortcuts import get_object_or_404
from django.utils import timezone
from drf_spectacular.utils import OpenApiResponse, extend_schema
from rest_framework import serializers, status
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import BaseThrottle, ScopedRateThrottle
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import (
    IsProjectMember,
    IsProjectNotArchived,
    McpReadableViewMixin,
    McpScope,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.scheduling.cpm_admission import CpmBusy, cpm_busy_response
from trueppm_api.apps.scheduling.provenance_serializers import AnswerProvenanceSerializer
from trueppm_api.apps.scheduling.serializers import ExternalInputsSerializer

from . import schedule_whatif as whatif
from .agent_scope import apply_agent_strips
from .baseline_variance_views import EXPERIMENTAL_EXTENSIONS
from .models import Project

DATE_RANGE_EXCEEDED_DETAIL = "Project schedule exceeds the representable date range."

MODES = whatif.MODES

# A schedule date outside this window is never a real plan, and a date near year 9999
# overflows the engine's week and span arithmetic into a 500 (#5446).
MOVE_MIN_DATE = date(1970, 1, 1)
MOVE_MAX_DATE = date(2100, 12, 31)


def _in_move_window(value: date) -> None:
    if not MOVE_MIN_DATE <= value <= MOVE_MAX_DATE:
        raise serializers.ValidationError(
            f"Must be between {MOVE_MIN_DATE.isoformat()} and {MOVE_MAX_DATE.isoformat()}."
        )


class WhatIfMoveSerializer(serializers.Serializer[dict[str, Any]]):
    """One task's proposed span from the client's local preview."""

    task_id = serializers.UUIDField()
    start = serializers.DateField(validators=[_in_move_window])
    finish = serializers.DateField(validators=[_in_move_window])

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        if attrs["finish"] < attrs["start"]:
            raise serializers.ValidationError({"finish": "Must be on or after start."})
        return attrs


class ScheduleWhatIfSerializer(serializers.Serializer[dict[str, Any]]):
    """The proposed moves and which verdict to compute."""

    mode = serializers.ChoiceField(choices=MODES, default="evaluate")
    moves = WhatIfMoveSerializer(many=True, allow_empty=False)

    def validate_moves(self, moves: list[dict[str, Any]]) -> list[dict[str, Any]]:
        if len(moves) > whatif.MAX_MOVES:
            raise serializers.ValidationError(f"At most {whatif.MAX_MOVES} moves per call.")
        ids = [str(m["task_id"]) for m in moves]
        if len(ids) != len(set(ids)):
            raise serializers.ValidationError("Each task may appear once.")
        return moves


class WhatIfLoadItemSerializer(serializers.Serializer[dict[str, Any]]):
    resource = serializers.UUIDField()
    resource_name = serializers.CharField()
    week = serializers.DateField(help_text="The Monday that starts the week.")
    load_pct = serializers.IntegerField(
        allow_null=True,
        help_text=(
            "Load over capacity that week: on each project the larger of the booked share and "
            "the TaskResource.units (with a full-time estimate for open tasks whose assignee "
            "has no resource row on them). Null when the person has no working time that week."
        ),
    )


class WhatIfPeopleLoadSerializer(serializers.Serializer[dict[str, Any]]):
    visibility = serializers.ChoiceField(
        choices=whatif.PEOPLE_LOAD_VISIBILITY,
        help_text=(
            "`full` for a Scheduler or above whose team shares the `capacity` signal "
            "with them (scope: every project they may read load on). `count_only` "
            "otherwise: the count covers this project's bookings and `items` is empty. "
            "For an agent token, load on projects closed to agent reads is not counted. "
            "When that leaves out a project where the caller is Scheduler or above, and the "
            "moved tasks have people assigned, the move comes back as `review` with "
            "`people_load_unchecked`."
        ),
    )
    over_allocated_count = serializers.IntegerField(
        help_text=(
            "Moved tasks' people over 100% in at least one affected week. For an agent "
            "token, load on projects closed to agent reads is not counted. When that leaves "
            "out a project where the caller is Scheduler or above, and the moved tasks have "
            "people assigned, the move comes back as `review` with `people_load_unchecked`."
        )
    )
    items = WhatIfLoadItemSerializer(many=True)


class WhatIfSlipSerializer(serializers.Serializer[dict[str, Any]]):
    task_id = serializers.UUIDField()
    qualified_id = serializers.CharField()
    sprint_id = serializers.UUIDField()
    sprint_finish = serializers.DateField()
    current_finish = serializers.DateField(allow_null=True)
    proposed_finish = serializers.DateField()


class WhatIfCommitmentSerializer(serializers.Serializer[dict[str, Any]]):
    slips = WhatIfSlipSerializer(many=True)
    accept_authority = serializers.BooleanField(
        help_text=(
            "The caller may apply the slip directly (with a reason). False for every "
            "API token: a token's slip becomes a pending request."
        )
    )


class WhatIfConstraintSerializer(serializers.Serializer[dict[str, Any]]):
    task_id = serializers.UUIDField()
    qualified_id = serializers.CharField()
    type = serializers.ChoiceField(choices=["start_no_earlier_than"])
    date = serializers.DateField()
    previous_date = serializers.DateField(allow_null=True)


class WhatIfFinishSerializer(serializers.Serializer[dict[str, Any]]):
    current = serializers.DateField(allow_null=True)
    whatif = serializers.DateField(allow_null=True)
    delta_working_days = serializers.IntegerField(
        allow_null=True, help_text="Signed working days; positive is later."
    )


class WhatIfCriticalPathSerializer(serializers.Serializer[dict[str, Any]]):
    joins = serializers.ListField(child=serializers.UUIDField())
    joins_qualified_ids = serializers.ListField(
        child=serializers.CharField(), help_text="Same order as `joins`."
    )
    leaves = serializers.ListField(child=serializers.UUIDField())
    leaves_qualified_ids = serializers.ListField(
        child=serializers.CharField(), help_text="Same order as `leaves`."
    )


class WhatIfRecomputeSerializer(serializers.Serializer[dict[str, Any]]):
    tasks_moved = serializers.IntegerField(help_text="Tasks whose CPM dates change.")
    moved_task_ids = serializers.ListField(child=serializers.UUIDField())
    moved_task_qualified_ids = serializers.ListField(
        child=serializers.CharField(), help_text="Same order as `moved_task_ids`."
    )
    finish = WhatIfFinishSerializer()
    critical_path = WhatIfCriticalPathSerializer()
    external_inputs = ExternalInputsSerializer(allow_null=True)


class WhatIfVerdictSerializer(serializers.Serializer[dict[str, Any]]):
    commit_mode = serializers.ChoiceField(
        choices=["apply", "review"],
        help_text="`apply`: the drop commits on release, with Undo. `review`: Confirm first.",
    )
    review_reasons = serializers.ListField(
        child=serializers.ChoiceField(choices=list(whatif.REVIEW_REASONS)),
        help_text=(
            "Why the drop needs review; empty means it applies on release. "
            "`people_load_unchecked`: some load was not checked, because the caller "
            "sees a count over this project's bookings only, or because the moves "
            "reach past the 26-week people-load horizon. For an agent token, load on "
            "projects closed to agent reads is not counted. When that leaves out a project "
            "where the caller is Scheduler or above, and the moved tasks have people "
            "assigned, the move comes back as `review` with `people_load_unchecked`."
        ),
    )
    people_load = WhatIfPeopleLoadSerializer()
    sprint_commitment = WhatIfCommitmentSerializer()
    constraints_added = WhatIfConstraintSerializer(many=True)
    recompute = WhatIfRecomputeSerializer(
        allow_null=True, help_text="Present for `mode: recompute`; null for `evaluate`."
    )


class ScheduleWhatIfResponseSerializer(serializers.Serializer[dict[str, Any]]):
    """The verdict, or ``null`` with a reason above the recompute ceiling."""

    mode = serializers.ChoiceField(choices=MODES)
    verdict = WhatIfVerdictSerializer(allow_null=True)
    reason = serializers.ChoiceField(choices=[whatif.CEILING_REASON], allow_null=True)
    as_of = serializers.DateTimeField()


ScheduleWhatIfResponseSerializer._declared_fields["_provenance"] = AnswerProvenanceSerializer()


class ScheduleWhatIfView(IdempotencyMixin, McpReadableViewMixin, APIView):
    """What a proposed schedule move would cause, without applying it.

    Read-only despite the POST verb (the move list does not fit a query string), so
    ``mcp:read`` tokens may call it (``token_read_only_post``). Any project member
    may ask; what the answer reveals is gated inside it: per-person load only to a
    Scheduler or above holding the ``capacity`` signal, and only for the moved tasks'
    people.
    """

    mcp_scope = McpScope.PATH
    agent_area = ("schedule", "resources")
    mcp_compute_heavy = True
    token_read_only_post = True
    # A read-only verdict: nothing is written, so replaying a cached response by
    # Idempotency-Key would only serve a stale answer after the plan moves.
    idempotency_exempt = True
    project_url_kwarg = "pk"
    permission_classes = [IsAuthenticated, IsProjectMember, IsProjectNotArchived]  # noqa: RUF012
    throttle_classes = [ScopedRateThrottle]  # noqa: RUF012
    throttle_scope = "schedule_whatif_evaluate"
    agent_strips: ClassVar[dict[str | None, dict[str, tuple[str, ...]]]] = {
        None: {
            "dependencies": (
                "verdict.recompute.external_inputs.links",
                "verdict.recompute.external_inputs.links_without_dates",
                # A recompute hashes the moved project, dependency list included.
                "_provenance.input_hash",
            )
        }
    }

    def get_throttles(self) -> list[BaseThrottle]:
        """Bill the mode the body asks for: recompute runs CPM, evaluate does not."""
        data = self.request.data
        mode = data.get("mode") if isinstance(data, dict) else None
        self.throttle_scope = (
            "schedule_whatif_recompute" if mode == "recompute" else "schedule_whatif_evaluate"
        )
        return super().get_throttles()

    @extend_schema(
        operation_id="project_schedule_whatif",
        summary="Verdict for a proposed schedule move (read-only)",
        request=ScheduleWhatIfSerializer,
        responses={
            200: ScheduleWhatIfResponseSerializer,
            400: OpenApiResponse(
                description=(
                    "Invalid body: more than 500 moves, a duplicate task, finish before "
                    "start, a date outside 1970-2100, a task that is not a committed task of "
                    "this project, or (recompute) a completed or summary task, a cyclic network, "
                    "or a schedule the engine refuses or cannot represent."
                )
            ),
            404: OpenApiResponse(description="Unknown project."),
            429: OpenApiResponse(description="Throttled; see Retry-After."),
            503: OpenApiResponse(
                description=(
                    "`schedule_busy`: recompute only; every CPM slot is in use. See Retry-After."
                )
            ),
        },
        extensions=EXPERIMENTAL_EXTENSIONS,
    )
    def post(self, request: Request, pk: str) -> Response:
        project = get_object_or_404(Project, pk=pk, is_deleted=False)
        self.check_object_permissions(request, project)
        body = ScheduleWhatIfSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        mode = body.validated_data["mode"]
        moves = [
            whatif.Move(str(m["task_id"]), m["start"], m["finish"])
            for m in body.validated_data["moves"]
        ]
        access = whatif.caller_access(request, project)
        key = whatif.cache_key(request, project, mode, moves, access)
        cached = cache.get(key)
        if cached is not None:
            return Response(apply_agent_strips(cached, request, self.agent_strips[None]))
        from trueppm_scheduler.engine import CyclicDependencyError

        from trueppm_api.apps.scheduling.answer_stamp import stamp_answer

        try:
            verdict, engine_inputs = whatif.compute_verdict(project, mode, moves, access)
        except CpmBusy:
            return cpm_busy_response()
        except (CyclicDependencyError, ValueError) as exc:
            # WhatIfInputError and the engine's InvalidScheduleInput are both ValueErrors.
            # codeql[py/stack-trace-exposure] -- intentional user-facing validation message
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except OverflowError:
            return Response(
                {"detail": DATE_RANGE_EXCEEDED_DETAIL}, status=status.HTTP_400_BAD_REQUEST
            )
        payload = {
            "mode": mode,
            "verdict": verdict,
            "reason": None if verdict is not None else whatif.CEILING_REASON,
            "as_of": timezone.now(),
        }
        data = ScheduleWhatIfResponseSerializer(
            stamp_answer(payload, engine_inputs=engine_inputs)
        ).data
        cache.set(key, data, whatif.CACHE_TTL_SECONDS)
        # After the cache write, so the stored answer stays whole for every caller.
        return Response(apply_agent_strips(data, request, self.agent_strips[None]))
