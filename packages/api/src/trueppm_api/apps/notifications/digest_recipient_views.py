"""Endpoints for a program's digest recipients and the signed-out opt-out (ADR-1738, #2705)."""

from __future__ import annotations

from typing import Any

from django.shortcuts import get_object_or_404
from drf_spectacular.utils import OpenApiResponse, extend_schema
from rest_framework import serializers, status
from rest_framework.permissions import AllowAny, IsAuthenticated
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import ScopedRateThrottle
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import (
    IsNotTokenAuthenticated,
    IsProgramAdmin,
    IsProgramNotClosed,
)
from trueppm_api.apps.idempotency.mixins import IdempotencyMixin
from trueppm_api.apps.projects.models import Program
from trueppm_api.core.openapi import validation_envelope_400

from . import digest_recipients
from .models import ProgramDigestRecipient

_REFUSAL = {
    "type": "object",
    "properties": {"code": {"type": "string"}, "detail": {"type": "string"}},
    "required": ["code", "detail"],
}


class ProgramDigestRecipientSerializer(serializers.ModelSerializer[ProgramDigestRecipient]):
    """One person on a program's digest list. Names only; the address is not repeated here."""

    name = serializers.SerializerMethodField(help_text="Full name, or the username without one.")
    added_by_name = serializers.SerializerMethodField(
        help_text=(
            "Who added them; null when that account is gone, or they opted out while not listed."
        )
    )

    class Meta:
        model = ProgramDigestRecipient
        fields = ["id", "user", "name", "added_by_name", "created_at", "opted_out_at"]  # noqa: RUF012
        read_only_fields = fields

    def get_name(self, obj: ProgramDigestRecipient) -> str:
        return obj.user.get_full_name() or obj.user.get_username()

    def get_added_by_name(self, obj: ProgramDigestRecipient) -> str | None:
        if obj.added_by is None:
            return None
        return obj.added_by.get_full_name() or obj.added_by.get_username()


class ProgramDigestRecipientListSerializer(serializers.Serializer[Any]):
    """The program's digest list and whether this server can send it."""

    email_ready = serializers.BooleanField(
        read_only=True,
        help_text=(
            "False when the server has no public web address (FRONTEND_BASE_URL), so an email "
            "could not carry an unsubscribe link. Nobody can be added and nothing is sent."
        ),
    )
    recipients = ProgramDigestRecipientSerializer(many=True, read_only=True)


class ProgramDigestRecipientAddSerializer(serializers.Serializer[Any]):
    """Add a member by user id. There is deliberately no way to name an email address."""

    user = serializers.IntegerField(
        min_value=1, max_value=2**31 - 1, help_text="User id of a current member of the program."
    )


class _ProgramDigestRecipientBase(IdempotencyMixin, APIView):
    """Program Manager or above, signed in as a person.

    Reading is held to the same floor as writing: the list says who opted out, which is
    about those people and not something every member needs. API tokens are refused, so an
    agent cannot decide who receives email.
    """

    permission_classes = [  # noqa: RUF012
        IsAuthenticated,
        IsNotTokenAuthenticated,
        IsProgramAdmin,
        IsProgramNotClosed,
    ]

    def _program(self) -> Program:
        program = get_object_or_404(Program, pk=self.kwargs["program_pk"], is_deleted=False)
        self.check_object_permissions(self.request, program)
        return program


class ProgramDigestRecipientListView(_ProgramDigestRecipientBase):
    """``GET|POST /api/v1/programs/<program_pk>/digest-recipients/``."""

    @extend_schema(
        summary="List the people a program's weekly digest is sent to",
        responses={200: ProgramDigestRecipientListSerializer},
    )
    def get(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        """Current members on the list, including those who opted out."""
        program = self._program()
        return Response(
            ProgramDigestRecipientListSerializer(
                {
                    "email_ready": digest_recipients.email_ready(),
                    "recipients": digest_recipients.recipients_of(program),
                }
            ).data
        )

    @extend_schema(
        summary="Send a program's weekly digest to one of its members",
        request=ProgramDigestRecipientAddSerializer,
        responses={
            201: ProgramDigestRecipientSerializer,
            200: OpenApiResponse(
                response=ProgramDigestRecipientSerializer,
                description="They were already on the list. Nothing changed.",
            ),
            # The envelope, not _REFUSAL: an invalid ``user`` answers with a field-keyed
            # body that has neither ``code`` nor ``detail``.
            400: validation_envelope_400(
                "``not_a_member``: not a current member of this program, or no such user. "
                "``recipient_unreachable``: deactivated account or no email address. "
                "A missing or out-of-range ``user`` is reported under that field, "
                "without ``code``."
            ),
            409: OpenApiResponse(
                response=_REFUSAL,
                description=(
                    "``recipient_opted_out``: they opted out, which an admin cannot undo. "
                    "``unsubscribe_link_unavailable``: the server has no public web address."
                ),
            ),
        },
    )
    def post(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        """Add a member. They are emailed at their own weekly slot."""
        program = self._program()
        body = ProgramDigestRecipientAddSerializer(data=request.data)
        body.is_valid(raise_exception=True)
        row, created = digest_recipients.add_recipient(
            program, body.validated_data["user"], request.user
        )
        return Response(
            ProgramDigestRecipientSerializer(row).data,
            status=status.HTTP_201_CREATED if created else status.HTTP_200_OK,
        )


class ProgramDigestRecipientDetailView(_ProgramDigestRecipientBase):
    """``DELETE /api/v1/programs/<program_pk>/digest-recipients/<pk>/``."""

    @extend_schema(
        summary="Stop sending a program's weekly digest to someone",
        request=None,
        responses={
            204: OpenApiResponse(description="Removed."),
            409: OpenApiResponse(
                response=_REFUSAL,
                description="``recipient_opted_out``: the record of an opt-out is kept.",
            ),
        },
    )
    def delete(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        """Remove an active recipient."""
        program = self._program()
        row = get_object_or_404(ProgramDigestRecipient, pk=self.kwargs["pk"], program=program)
        digest_recipients.remove_recipient(row, request.user)
        return Response(status=status.HTTP_204_NO_CONTENT)


class DigestUnsubscribeSerializer(serializers.Serializer[Any]):
    """The token from the email's link."""

    token = serializers.CharField(max_length=512)


class DigestUnsubscribeView(APIView):
    """``POST /api/v1/digest-unsubscribe/``: stop a program's email without signing in.

    Holding a value this server signed for this purpose is the whole authorization, and
    all it can do is stop that one email. Only ``POST`` is routed, so a mail scanner
    following links changes nothing. The answer is the same for every signed token, so it
    does not say whether the person is still on the list, the program or the server.
    """

    permission_classes = [AllowAny]  # noqa: RUF012
    authentication_classes: list[Any] = []  # noqa: RUF012
    throttle_classes = [ScopedRateThrottle]  # noqa: RUF012
    throttle_scope = "digest_unsubscribe"

    @extend_schema(
        tags=["programs"],
        summary="Stop a program's weekly digest from its email link",
        description=(
            "Takes the signed token from the link in a program digest email. No sign-in. "
            "Every token this server signed gets the same 200. Permanent for program "
            "managers: they cannot add the person again."
        ),
        request=DigestUnsubscribeSerializer,
        responses={
            200: OpenApiResponse(
                response={
                    "type": "object",
                    "properties": {"detail": {"type": "string"}},
                    "required": ["detail"],
                },
                description="The email is stopped.",
            ),
            400: OpenApiResponse(response=_REFUSAL, description="``invalid_token``."),
        },
        auth=[],
    )
    def post(self, request: Request, *args: Any, **kwargs: Any) -> Response:
        """Record the opt-out."""
        body = DigestUnsubscribeSerializer(data=request.data)
        target = (
            digest_recipients.read_unsubscribe_token(body.validated_data["token"])
            if body.is_valid()
            else None
        )
        if target is None:
            return Response(
                {"code": "invalid_token", "detail": "This link is not valid."},
                status=status.HTTP_400_BAD_REQUEST,
            )
        digest_recipients.opt_out(*target)
        return Response({"detail": "This email is stopped."})
