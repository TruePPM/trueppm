"""``POST /project-templates/{id}/preview/``: a schedule from a template, unsaved."""

from __future__ import annotations

from typing import Any

from django.conf import settings
from django.shortcuts import get_object_or_404
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import (
    OpenApiResponse,
    extend_schema,
    extend_schema_serializer,
    inline_serializer,
)
from rest_framework import serializers, status
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import ScopedRateThrottle
from rest_framework.views import APIView

from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects.calendar_settings import (
    calendar_override_locked,
)
from trueppm_api.apps.projects.models import Calendar, ProjectTemplate
from trueppm_api.apps.projects.project_templates import (
    TemplateStructureError,
)
from trueppm_api.apps.projects.template_preview import (
    PreviewInputs,
    build_preview_inputs,
    diagnose_preview,
    preview_payload,
    schedule_preview,
)
from trueppm_api.apps.projects.template_services import refuse_retired_template
from trueppm_api.apps.projects.template_views import OUTLINE_KIND_CHOICES, visible_to
from trueppm_api.apps.scheduling.serializers import (
    _WORKING_TIME_DELTA_HELP,
    MonteCarloForecastDiagnosticSerializer,
)
from trueppm_api.core.openapi import validation_envelope_400
from trueppm_api.core.request_body import object_body

#: Where a preview's calendar came from; `project` is the one the request named.
PREVIEW_CALENDAR_SOURCES = ["project", "workspace", "system_default"]


@extend_schema_serializer(component_name="ProjectTemplatePreview")
class TemplatePreviewRequestSerializer(serializers.Serializer[Any]):
    """The two choices that decide a template's dates."""

    start = serializers.DateField(
        help_text=(
            "Project start date. Work is never scheduled before today, so a start in the "
            "past gives the dates a project created today would get; see `status_date`."
        )
    )
    calendar = serializers.PrimaryKeyRelatedField(
        queryset=Calendar.objects.filter(is_deleted=False),
        required=False,
        allow_null=True,
        help_text=(
            "Working calendar. Null or absent inherits one, as a new project outside a "
            "program does: the workspace's, then Monday to Friday. A program template's "
            "program calendar is not used."
        ),
    )


_DELTA_HELP = f"The percentile minus `cpm_finish`. {_WORKING_TIME_DELTA_HELP}"

_PreviewResponse = inline_serializer(
    name="ProjectTemplatePreview",
    fields={
        "template": serializers.UUIDField(),
        "template_version": serializers.IntegerField(),
        "start": serializers.DateField(help_text="The requested start, echoed."),
        "status_date": serializers.DateField(
            help_text="The data date used: today on the workspace's clock."
        ),
        "calendar": inline_serializer(
            name="ProjectTemplatePreviewCalendar",
            fields={
                "id": serializers.UUIDField(allow_null=True),
                "name": serializers.CharField(allow_null=True),
                "source": serializers.ChoiceField(
                    choices=PREVIEW_CALENDAR_SOURCES,
                    help_text=(
                        "`project` is the calendar the request named; the others were "
                        "inherited. `system_default` has no id: Monday to Friday, no holidays."
                    ),
                ),
            },
        ),
        "cpm_finish": serializers.DateField(
            allow_null=True, help_text="Null only for a template with nothing to schedule."
        ),
        "cpm_finish_at_day_start": serializers.BooleanField(allow_null=True),
        "p50": serializers.DateField(allow_null=True),
        "p80": serializers.DateField(
            allow_null=True,
            help_text=(
                "Null, like `p50` and `p95`, when the forecast has no range; "
                "`forecast_diagnostic.reason` then says why."
            ),
        ),
        "p95": serializers.DateField(allow_null=True),
        "p50_at_day_start": serializers.BooleanField(allow_null=True),
        "p80_at_day_start": serializers.BooleanField(allow_null=True),
        "p95_at_day_start": serializers.BooleanField(allow_null=True),
        "delta_vs_cpm": inline_serializer(
            name="ProjectTemplatePreviewDelta",
            fields={
                "p50": serializers.IntegerField(allow_null=True, help_text=_DELTA_HELP),
                "p80": serializers.IntegerField(allow_null=True, help_text=_DELTA_HELP),
                "p95": serializers.IntegerField(allow_null=True, help_text=_DELTA_HELP),
            },
        ),
        "n_simulations": serializers.IntegerField(
            allow_null=True, help_text="Null when no task had a range to sample."
        ),
        "forecast_diagnostic": MonteCarloForecastDiagnosticSerializer(),
        "tasks": inline_serializer(
            name="ProjectTemplatePreviewTask",
            many=True,
            fields={
                "id": serializers.UUIDField(
                    help_text=("Stable per template row. Not a task id: applying creates new ones.")
                ),
                "name": serializers.CharField(),
                "kind": serializers.ChoiceField(choices=OUTLINE_KIND_CHOICES),
                "wbs_path": serializers.CharField(allow_null=True),
                "depth": serializers.IntegerField(min_value=0),
                "duration": serializers.IntegerField(help_text="Working days."),
                "optimistic_duration": serializers.IntegerField(allow_null=True),
                "most_likely_duration": serializers.IntegerField(allow_null=True),
                "pessimistic_duration": serializers.IntegerField(allow_null=True),
                "early_start": serializers.DateField(
                    allow_null=True, help_text="Null for an epic, which is not scheduled."
                ),
                "early_finish": serializers.DateField(allow_null=True),
                "milestone_at_day_end": serializers.BooleanField(),
                "total_float": serializers.IntegerField(allow_null=True),
                "is_critical": serializers.BooleanField(allow_null=True),
            },
        ),
        "warnings": serializers.ListField(
            child=serializers.CharField(),
            help_text="Links the template carries that applying it would leave out.",
        ),
    },
)


# Left inside the request transaction, unlike the Monte Carlo what-if: this one is a POST
# an API token can send, and a token's audit row commits in that transaction. The compute
# slots bound how many connections it can hold.
class ProjectTemplatePreviewView(IdempotencyMixin, APIView):
    """Schedule and forecast a template on a start date and calendar, writing nothing.

    Any signed-in user who can see the template may preview it. That is who may apply
    it: applying takes Admin on the target project, creating a project makes the caller
    its Owner, and any signed-in user may create one. If project creation is ever
    restricted, this view has to follow.
    """

    permission_classes = [IsAuthenticated]  # noqa: RUF012
    # Nothing is written, so there is nothing to replay, and storing the key would be
    # this endpoint's only write.
    idempotency_exempt = True
    throttle_classes = [ScopedRateThrottle]  # noqa: RUF012
    throttle_scope = "template_preview"

    @extend_schema(
        operation_id="project_template_preview",
        summary="Preview the schedule a template would give",
        request=TemplatePreviewRequestSerializer,
        responses={
            200: _PreviewResponse,
            400: validation_envelope_400(
                "`start` is missing or not a date, `calendar` is unknown, the template's "
                "stored document is unusable (`template`, as `apply` answers), the "
                "schedule runs past the representable dates or the engine refuses it "
                "(`detail`), or the template is over the server's Monte Carlo task cap "
                "(`code: simulation_cap_exceeded`, with `max_tasks`)."
            ),
            403: OpenApiResponse(
                description=(
                    "A calendar was named while the workspace locks projects to its own. "
                    "Creating a project with it would be refused too; omit `calendar`."
                )
            ),
            404: OpenApiResponse(description="No such template, or the caller cannot see it."),
            409: OpenApiResponse(
                description=(
                    "The template is retired (`code: template_retired`), as `apply` answers."
                )
            ),
            503: OpenApiResponse(
                response=OpenApiTypes.OBJECT,
                description=(
                    "No compute slot freed up. Body {code: schedule_busy | "
                    "simulation_busy, detail}; retry after Retry-After. Or the "
                    "simulation ran past the server's time budget: {code: "
                    "simulation_time_exceeded, detail}, with no Retry-After."
                ),
            ),
        },
        description=(
            "CPM dates for every row of the template and a P50 / P80 / P95 finish, for a "
            "start date and calendar. Creates nothing. The dates are the ones a project "
            "created today outside any program, with this start and calendar, gets from "
            "`apply`. Percentiles "
            "are repeatable for the same request on the same day; a real project draws "
            "its own random sample, so its percentiles can differ slightly."
        ),
    )
    def post(self, request: Request, pk: str) -> Response:
        from trueppm_scheduler.engine import CyclicDependencyError, SimulationCapExceeded

        from trueppm_api.apps.scheduling.cpm_admission import cpm_busy_response, cpm_slot
        from trueppm_api.apps.scheduling.mc_admission import busy_response, simulation_slot
        from trueppm_api.apps.scheduling.views import (
            _DATE_RANGE_EXCEEDED_DETAIL,
            _simulation_cap_response,
        )

        template = get_object_or_404(
            visible_to(ProjectTemplate.objects.all(), request.user),
            pk=pk,
        )
        # Same refusal as `apply`: a preview is only worth showing for a template that
        # can still be applied.
        refuse_retired_template(template)
        body = TemplatePreviewRequestSerializer(data=object_body(request))
        body.is_valid(raise_exception=True)
        calendar = body.validated_data.get("calendar")
        if calendar is not None:
            self._refuse_locked_calendar()

        try:
            inputs = build_preview_inputs(
                template, start=body.validated_data["start"], calendar=calendar
            )
            with cpm_slot() as admitted:
                if not admitted:
                    return cpm_busy_response()
                cpm_finish = schedule_preview(inputs)
            mc_result = None
            # With nothing to sample, every run would land on the CPM finish.
            if diagnose_preview(inputs, deterministic=False)["tasks_with_variance"]:
                with simulation_slot() as admitted:
                    if not admitted:
                        return busy_response()
                    mc_result = _simulate(inputs)
        except TemplateStructureError as exc:
            raise ValidationError({"template": str(exc)}) from exc
        except SimulationCapExceeded as exc:
            # codeql[py/stack-trace-exposure] -- intentional user-facing validation message
            return _simulation_cap_response(exc)
        except (CyclicDependencyError, ValueError) as exc:
            # codeql[py/stack-trace-exposure] -- intentional user-facing validation message
            return Response({"detail": str(exc)}, status=status.HTTP_400_BAD_REQUEST)
        except OverflowError:
            return Response(
                {"detail": _DATE_RANGE_EXCEEDED_DETAIL}, status=status.HTTP_400_BAD_REQUEST
            )
        return Response(
            preview_payload(template, inputs, cpm_finish=cpm_finish, mc_result=mc_result)
        )

    def _refuse_locked_calendar(self) -> None:
        """Refuse a calendar the project serializer would refuse on create."""
        from trueppm_api.apps.workspace.models import Workspace

        if calendar_override_locked(Workspace.load()):
            raise PermissionDenied(
                "This workspace's calendar policy locks the working calendar to the "
                "workspace default — it can't be overridden per project."
            )


def _simulate(inputs: PreviewInputs) -> Any:
    """One Monte Carlo run at the most iterations the server admits for this size.

    The run count is the server's to choose, so there is no request to refuse for it: an
    over-cap template is refused by the engine, as on the run endpoint.
    """
    from trueppm_scheduler.engine import monte_carlo

    from trueppm_api.apps.scheduling.mc_admission import admit_runs, mc_deadline_kwargs
    from trueppm_api.apps.scheduling.views import _mc_input_seed, _mc_lag_delta_kwargs

    runs = admit_runs(len(inputs.graph.leaf_db_tasks), None).runs
    return monte_carlo(
        inputs.sched_project,
        runs=runs,
        seed=_mc_input_seed(inputs.sched_project, runs),
        max_runs=settings.MC_SIMULATION_CAP,
        max_tasks=settings.MC_TASK_CAP,
        **_mc_lag_delta_kwargs(),
        **mc_deadline_kwargs(),
    )
