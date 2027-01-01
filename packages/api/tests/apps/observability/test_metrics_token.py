"""The metrics-only scrape credential, ``TRUEPPM_METRICS_TOKEN``.

What makes a scrape job keep working is that the credential never expires, so that is
asserted against the access JWT it replaces, with the clock moved past the JWT's
lifetime. The rest pins the blast radius: a GET on the four monitoring routes, and
nothing else anywhere in the URLconf.
"""

from __future__ import annotations

import datetime
from typing import Any

import pytest
from django.conf import settings as django_settings
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.urls import URLPattern, URLResolver, get_resolver
from django.utils import timezone
from rest_framework.test import APIClient
from rest_framework_simplejwt.tokens import AccessToken

from trueppm_api.apps.access.permissions import is_workspace_operator
from trueppm_api.apps.observability.models import BeatHeartbeat
from trueppm_api.apps.observability.scrape_auth import MetricsScraper, MetricsTokenAuthentication
from trueppm_api.core.security_checks import check_metrics_token, validate_metrics_token

TOKEN = "scrape-" + "a1B2" * 10
NEXT = "scrape-" + "c3D4" * 10

SCRAPE_ROUTES = {
    "api/v1/health/beat/",
    "api/v1/health/dead-letter/",
    "api/v1/health/email/",
    "api/v1/health/mcp/",
}
SCRAPE_URLS = sorted(f"/{route}" for route in SCRAPE_ROUTES)

pytestmark = pytest.mark.django_db


@pytest.fixture(autouse=True)
def _metrics_token(settings: Any) -> Any:
    settings.TRUEPPM_METRICS_TOKEN = TOKEN
    settings.TRUEPPM_METRICS_TOKEN_FALLBACKS = []
    cache.clear()
    BeatHeartbeat.objects.update_or_create(
        singleton_key=1, defaults={"last_heartbeat": timezone.now()}
    )
    yield
    cache.clear()


def _client(token: str) -> APIClient:
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {token}")
    return client


@pytest.mark.parametrize("url", SCRAPE_URLS)
def test_reads_every_monitoring_route(url: str) -> None:
    assert _client(TOKEN).get(url).status_code == 200


def test_outlives_the_access_jwt_it_replaces(monkeypatch: pytest.MonkeyPatch) -> None:
    """Past the JWT's lifetime the JWT is refused and the metrics token still reads."""
    url = "/api/v1/health/dead-letter/"
    admin = get_user_model().objects.create_superuser(username="op", password="pw")
    jwt = str(AccessToken.for_user(admin))
    assert _client(jwt).get(url).status_code == 200

    lifetime = django_settings.SIMPLE_JWT["ACCESS_TOKEN_LIFETIME"]
    for elapsed in (lifetime + datetime.timedelta(minutes=1), datetime.timedelta(days=365)):
        later = timezone.now() + elapsed

        class _Later(datetime.datetime):
            @classmethod
            def now(cls, tz: Any = None) -> Any:
                return later.astimezone(tz)  # noqa: B023

        with monkeypatch.context() as patch:
            # PyJWT is what enforces ``exp``; Django's clock covers everything else.
            patch.setattr("jwt.api_jwt.datetime", _Later)
            patch.setattr("django.utils.timezone.now", lambda: later)  # noqa: B023
            assert _client(jwt).get(url).status_code == 401
            assert _client(TOKEN).get(url).status_code == 200


@pytest.mark.parametrize("url", SCRAPE_URLS)
@pytest.mark.parametrize(
    "bad", [TOKEN[:-1], TOKEN + "x", TOKEN.upper(), "", "tppm_" + "0" * 64, "caf\xe9" * 10]
)
def test_any_other_value_is_a_401(url: str, bad: str) -> None:
    assert _client(bad).get(url).status_code == 401


@pytest.mark.parametrize("url", SCRAPE_URLS)
def test_off_when_unset(url: str, settings: Any) -> None:
    """Unset means off, and a leftover fallback does not keep the credential alive."""
    settings.TRUEPPM_METRICS_TOKEN = ""
    settings.TRUEPPM_METRICS_TOKEN_FALLBACKS = [TOKEN]
    assert _client(TOKEN).get(url).status_code == 401
    assert _client("").get(url).status_code == 401


def test_rotation_accepts_both_values_then_only_the_new_one(settings: Any) -> None:
    url = "/api/v1/health/email/"
    settings.TRUEPPM_METRICS_TOKEN = NEXT
    settings.TRUEPPM_METRICS_TOKEN_FALLBACKS = [TOKEN]
    assert _client(TOKEN).get(url).status_code == 200
    assert _client(NEXT).get(url).status_code == 200
    settings.TRUEPPM_METRICS_TOKEN_FALLBACKS = []
    assert _client(TOKEN).get(url).status_code == 401
    assert _client(NEXT).get(url).status_code == 200


@pytest.mark.parametrize("url", SCRAPE_URLS)
@pytest.mark.parametrize("method", ["post", "put", "patch", "delete", "options"])
def test_is_a_get_only_credential(url: str, method: str) -> None:
    assert getattr(_client(TOKEN), method)(url).status_code == 401


@pytest.mark.parametrize(
    "url",
    [
        "/api/v1/health/system/",
        "/api/v1/health/diagnostics/",
        "/api/v1/health/retention/",
        "/api/v1/health/email/deliverability/",
        "/api/v1/projects/",
        "/api/v1/auth/me/",
        "/api/v1/admin/failed-tasks/",
    ],
)
def test_opens_nothing_else(url: str) -> None:
    assert _client(TOKEN).get(url).status_code == 401


def _routes(resolver: Any = None, prefix: str = "") -> list[tuple[str, URLPattern]]:
    found: list[tuple[str, URLPattern]] = []
    for entry in (resolver or get_resolver()).url_patterns:
        path = prefix + str(entry.pattern)
        if isinstance(entry, URLResolver):
            found.extend(_routes(entry, path))
        else:
            found.append((path, entry))
    return found


def test_only_the_monitoring_routes_recognize_the_credential() -> None:
    """The blast radius over the whole URLconf, not a sample of it."""
    admitting = {
        path
        for path, entry in _routes()
        if MetricsTokenAuthentication
        in (getattr(getattr(entry.callback, "cls", None), "authentication_classes", None) or [])
    }
    assert admitting == SCRAPE_ROUTES


def test_principal_holds_no_authority() -> None:
    scraper = MetricsScraper()
    assert scraper.is_superuser is False
    assert scraper.is_staff is False
    assert scraper.has_perm("auth.view_user") is False
    assert is_workspace_operator(scraper) is False


def test_scrapes_do_not_share_the_anonymous_bucket(monkeypatch: pytest.MonkeyPatch) -> None:
    """Signed-out traffic from the scraper's address must not starve the scrape."""
    from trueppm_api.core.throttling import ProbeExemptAnonRateThrottle

    monkeypatch.setattr(ProbeExemptAnonRateThrottle, "rate", "1/min", raising=False)
    for _ in range(3):
        assert _client(TOKEN).get("/api/v1/health/dead-letter/").status_code == 200


def test_operator_and_ordinary_user_are_unchanged() -> None:
    user_model = get_user_model()
    operator = user_model.objects.create_superuser(username="root", password="pw")
    member = user_model.objects.create_user(username="member", password="pw", is_staff=True)
    for url in SCRAPE_URLS:
        assert _client(str(AccessToken.for_user(operator))).get(url).status_code == 200
        assert _client(str(AccessToken.for_user(member))).get(url).status_code == 403


# --- Boot validation -------------------------------------------------------------------


def test_validator_accepts_unset_and_strong_values() -> None:
    assert validate_metrics_token("", [], debug=False) == []
    assert validate_metrics_token(TOKEN, [NEXT], debug=False) == []


@pytest.mark.parametrize(
    ("token", "fallbacks", "expected"),
    [
        ("short", [], "minimum is 32"),
        ("change-me-" + "a" * 40, [], "placeholder"),
        ("two words " + "a" * 40, [], "not valid in a bearer token"),
        ("tppm_" + "0" * 64, [], "TruePPM API token"),
        ("k" * 50, [], "SECRET_KEY"),
        (TOKEN, [NEXT, ""], "TRUEPPM_METRICS_TOKEN_FALLBACKS[1] is empty"),
        (TOKEN, ["short"], "TRUEPPM_METRICS_TOKEN_FALLBACKS[0]"),
        ("", [TOKEN], "TRUEPPM_METRICS_TOKEN is empty"),
    ],
)
def test_validator_rejects(token: str, fallbacks: list[str], expected: str) -> None:
    errors = validate_metrics_token(token, fallbacks, other_secrets=("k" * 50,), debug=False)
    assert len(errors) == 1
    assert expected in str(errors[0].msg)
    for value in (token, *fallbacks):
        assert not value or value not in str(errors[0].msg)
    assert validate_metrics_token(token, fallbacks, debug=True) == []


@pytest.mark.parametrize(
    "name",
    [
        "SECRET_KEY",
        "SECRET_KEY_FALLBACKS",
        "JWT_SIGNING_KEY",
        "JWT_SIGNING_KEY_FALLBACKS",
        "INTEGRATION_ENCRYPTION_KEY",
        "INTEGRATION_ENCRYPTION_KEY_FALLBACKS",
    ],
)
def test_deploy_check_refuses_a_token_equal_to_any_key(settings: Any, name: str) -> None:
    """``manage.py check --deploy`` compares against the same keys the boot check does."""
    settings.DEBUG = False
    assert check_metrics_token() == []
    setattr(settings, name, [TOKEN] if name.endswith("_FALLBACKS") else TOKEN)
    (error,) = check_metrics_token()
    assert "is the same value as" in str(error.msg)
