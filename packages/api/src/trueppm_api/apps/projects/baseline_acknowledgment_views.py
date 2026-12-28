"""The Read to Author confirm on a baselined plan, recorded server-side (ADR-1749)."""

from __future__ import annotations

from typing import Any

from django.shortcuts import get_object_or_404
from drf_spectacular.utils import extend_schema
from rest_framework import serializers
from rest_framework.permissions import IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import (
    IsNotTokenAuthenticated,
    IsProjectMember,
    IsProjectNotArchived,
    IsProjectPlanAuthor,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects.models import Baseline, BaselineAcknowledgment, Project


class BaselineAcknowledgmentSerializer(serializers.Serializer[Any]):
    """Whether the signed-in user has confirmed editing against this baseline."""

    acknowledged = serializers.BooleanField()
    acknowledged_at = serializers.DateTimeField(
        allow_null=True,
        help_text="When the server recorded the confirm. Null when there is none.",
    )


def _state(row: BaselineAcknowledgment | None) -> Response:
    return Response(
        BaselineAcknowledgmentSerializer(
            {
                "acknowledged": row is not None,
                "acknowledged_at": row.acknowledged_at if row is not None else None,
            }
        ).data
    )


class BaselineAcknowledgmentView(IdempotencyMixin, APIView):
    """GET/POST /projects/{project_pk}/baselines/{baseline_pk}/acknowledgment/

    Both act on the caller's own acknowledgment only; other members read it in the
    project changelog. GET is open to any project member. POST takes a signed-in
    person who may enter Author mode (the rule the toggle itself follows): a token
    has not read the sentence, and a Viewer has nothing to confirm.

    POST takes no body and is naturally idempotent: a repeat returns the first
    record and its original time.
    """

    #: Read by the schema generator so token auth is not advertised for the POST.
    token_refused_methods = frozenset({"POST"})
    token_refusal_guard = IsNotTokenAuthenticated

    def get_permissions(self) -> list[Any]:
        if self.request.method in self.token_refused_methods:
            return [
                IsAuthenticated(),
                IsNotTokenAuthenticated(),
                IsProjectPlanAuthor(),
                IsProjectNotArchived(),
            ]
        return [IsAuthenticated(), IsProjectMember()]

    def _baseline(self, request: Request, project_pk: str, baseline_pk: str) -> Baseline:
        project = get_object_or_404(Project, pk=project_pk, is_deleted=False)
        self.check_object_permissions(request, project)
        return get_object_or_404(Baseline, pk=baseline_pk, project=project, is_deleted=False)

    @extend_schema(
        summary="Read your acknowledgment of a baseline",
        responses={200: BaselineAcknowledgmentSerializer},
    )
    def get(self, request: Request, project_pk: str, baseline_pk: str) -> Response:
        baseline = self._baseline(request, project_pk, baseline_pk)
        return _state(
            BaselineAcknowledgment.objects.filter(
                baseline=baseline,
                user=request.user,  # type: ignore[misc]
            ).first()
        )

    @extend_schema(
        summary="Record that you are editing against a baseline",
        request=None,
        responses={200: BaselineAcknowledgmentSerializer},
    )
    def post(self, request: Request, project_pk: str, baseline_pk: str) -> Response:
        baseline = self._baseline(request, project_pk, baseline_pk)
        # get_or_create re-reads on the unique-constraint IntegrityError, so two
        # concurrent confirms converge on one row and one changelog entry.
        row, _ = BaselineAcknowledgment.objects.get_or_create(
            baseline=baseline,
            user=request.user,  # type: ignore[misc]
            defaults={"project_id": baseline.project_id},
        )
        return _state(row)
