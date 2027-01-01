"""The metrics-only scrape credential for the ``/health/*`` monitoring routes.

A monitoring system needs a credential that does not expire and cannot do anything
else. An access JWT expires in 15 minutes, and a superuser's personal token reads and
writes everything that superuser can, so neither belongs in a Prometheus config.

``TRUEPPM_METRICS_TOKEN`` is that credential: a value the operator generates and
supplies through the environment. It is not a user, has no row in the database, and is
recognized only by the views that list :class:`MetricsTokenAuthentication`. Everywhere
else it is an unknown bearer value and answers 401.
"""

from __future__ import annotations

from typing import Any

from django.conf import settings
from django.contrib.auth.models import AnonymousUser
from drf_spectacular.extensions import OpenApiAuthenticationExtension
from rest_framework.authentication import BaseAuthentication, get_authorization_header
from rest_framework.request import Request
from rest_framework.settings import api_settings
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import IsWorkspaceOperator
from trueppm_api.core.constant_time import constant_time_equal


class MetricsScraper(AnonymousUser):
    """The principal behind a valid metrics token: authenticated, but nobody.

    It subclasses ``AnonymousUser`` so that every permission and ownership question
    answers "no". ``is_authenticated`` is true only so DRF's per-user throttle counts
    scrapes in a bucket of their own (keyed on ``pk``). The per-IP anonymous bucket is
    shared with every signed-out client behind the same proxy, and a scraper starved by
    that traffic is an alert that silently stops working.
    """

    pk = "metrics-scraper"  # type: ignore[assignment]
    username = "metrics-scraper"  # type: ignore[assignment]

    @property
    def is_authenticated(self) -> bool:  # type: ignore[override]
        return True

    @property
    def is_anonymous(self) -> bool:  # type: ignore[override]
        return False

    def __str__(self) -> str:
        return self.username


def _accepted_tokens() -> list[str]:
    """The primary token, then the rotation fallbacks; empty when the feature is off.

    An unset primary disables the fallbacks too, so clearing ``TRUEPPM_METRICS_TOKEN``
    always turns the credential off. Blank entries are dropped because an empty secret
    would match an empty bearer value.
    """
    primary = settings.TRUEPPM_METRICS_TOKEN
    if not primary:
        return []
    return [token for token in (primary, *settings.TRUEPPM_METRICS_TOKEN_FALLBACKS) if token]


class MetricsTokenAuthentication(BaseAuthentication):
    """Authenticate ``Authorization: Bearer <TRUEPPM_METRICS_TOKEN>`` on a ``GET``.

    Any other bearer value returns ``None`` rather than raising, so an operator's JWT or
    personal token still reaches the authenticators listed after this one, and a wrong
    metrics token gets their ordinary 401.
    """

    def authenticate(self, request: Request) -> tuple[MetricsScraper, None] | None:
        """Return the scraper principal when the bearer value is an accepted token."""
        if request.method != "GET":
            return None
        parts = get_authorization_header(request).split()
        if len(parts) != 2 or parts[0].lower() != b"bearer":
            return None
        # Every token is compared, with no early exit, so response time does not say
        # which entry matched.
        matches = [constant_time_equal(parts[1], token) for token in _accepted_tokens()]
        return (MetricsScraper(), None) if any(matches) else None

    def authenticate_header(self, request: Request) -> str:
        """Answer a missing credential with a 401 challenge, like the JWT default."""
        return "Bearer"


class IsMetricsScraperOrWorkspaceOperator(IsWorkspaceOperator):
    """Admit the metrics token, or the install operator signed in as themselves."""

    def has_permission(self, request: Request, view: APIView) -> bool:
        """Return whether the caller is the scraper principal or a superuser."""
        return isinstance(request.user, MetricsScraper) or super().has_permission(request, view)


#: Authenticators for a scrape target: the metrics token, then the project default stack.
METRICS_AUTHENTICATION_CLASSES: list[Any] = [
    MetricsTokenAuthentication,
    *api_settings.DEFAULT_AUTHENTICATION_CLASSES,
]


class MetricsTokenScheme(OpenApiAuthenticationExtension):  # type: ignore[no-untyped-call]
    """drf-spectacular security scheme for the metrics token."""

    target_class = "trueppm_api.apps.observability.scrape_auth.MetricsTokenAuthentication"
    name = "metricsTokenAuth"

    def get_security_definition(self, auto_schema: Any) -> dict[str, Any]:
        """Describe the operator-supplied bearer value."""
        return {
            "type": "http",
            "scheme": "bearer",
            "description": (
                "Metrics token. Send as `Authorization: Bearer <token>`, where the token "
                "is the value the operator set in `TRUEPPM_METRICS_TOKEN`. It does not "
                "expire, and it authorizes a GET on the operations that list this scheme "
                "and nothing else. Off when the variable is unset."
            ),
        }
