"""Production settings — security hardened, secrets from environment."""

from __future__ import annotations

import logging
import urllib.parse

import environ

from trueppm_api.apps.observability.logging import build_logging_config
from trueppm_api.core.security_checks import (
    validate_allowed_hosts,
    validate_attachment_storage,
    validate_demo_read_only_enforcement,
    validate_frontend_base_url,
    validate_integration_encryption_key,
    validate_integration_encryption_key_fallbacks,
    validate_metrics_token,
    validate_project_soft_delete_retention,
    validate_secret_key,
    validate_secret_key_fallbacks,
    validate_service_credentials,
    validate_signing_key,
    validate_signing_key_fallbacks,
)

from .base import *  # noqa: F403
from .base import (
    ALLOW_LOCAL_ATTACHMENT_STORAGE,
    ALLOW_UNENCRYPTED_DB,
    ALLOW_WILDCARD_ALLOWED_HOSTS,
    DATABASES,
    DEMO_READ_ONLY,
    DJANGO_LOG_LEVEL,
    FRONTEND_BASE_URL,
    INTEGRATION_ENCRYPTION_KEY,
    INTEGRATION_ENCRYPTION_KEY_FALLBACKS,
    JWT_SIGNING_KEY_FALLBACKS,
    MEDIA_ROOT,
    MIDDLEWARE,
    REDIS_URL,
    SECRET_KEY_FALLBACKS,
    SIMPLE_JWT,
    STORAGES,
    TRUEPPM_METRICS_TOKEN,
    TRUEPPM_METRICS_TOKEN_FALLBACKS,
    TRUEPPM_PROJECT_SOFT_DELETE_RETENTION_DAYS,
)

env = environ.Env()

DEBUG = False

# Prefix for every import-time boot-guard failure below.
_REFUSING_TO_START = "Refusing to start: "

# Logger name shared by every import-time boot-guard warning below (python:S1192).
_SETTINGS_LOGGER_NAME = "trueppm.settings"

# Force single-line JSON logs in production so a collector (Loki/ELK/CloudWatch)
# can index each record's fields — including the OTel trace_id/span_id/request_id
# the filter injects (ADR-0223, #1899) — for log-to-trace correlation. The base
# config defaults to human-readable console output for dev; here we always emit
# JSON regardless of TRUEPPM_LOG_JSON, while still honouring DJANGO_LOG_LEVEL.
LOGGING = build_logging_config(level=DJANGO_LOG_LEVEL, json_output=True)

ALLOWED_HOSTS = env.list("ALLOWED_HOSTS")

# Refuse to boot on a bare-wildcard ALLOWED_HOSTS (#3515). Host validation is the
# only bound on the host the API reports, and therefore on every absolute URL it
# builds; "*" removes it. Same import-time enforcement as the guards below, since
# gunicorn/asgi workers never run `manage.py check`. Operators whose host set is
# genuinely unknowable opt in via TRUEPPM_ALLOW_WILDCARD_HOSTS=true and keep the
# warning instead — the TRUEPPM_ALLOW_UNENCRYPTED_DB shape, chosen so an existing
# install running "*" has a one-variable remedy rather than a crash-loop.
_wildcard_host_errors = validate_allowed_hosts(
    ALLOWED_HOSTS, debug=DEBUG, allow_wildcard=ALLOW_WILDCARD_ALLOWED_HOSTS
)
if _wildcard_host_errors:
    raise RuntimeError(_REFUSING_TO_START + "; ".join(str(e.msg) for e in _wildcard_host_errors))
if ALLOW_WILDCARD_ALLOWED_HOSTS and "*" in ALLOWED_HOSTS:
    logging.getLogger(_SETTINGS_LOGGER_NAME).warning(
        "ALLOWED_HOSTS contains the wildcard '*', so Django performs no host "
        "validation. Absolute URLs the API builds (the OIDC redirect_uri and the "
        "inbound Git-webhook URL) will follow whatever host the caller sends. "
        "Proceeding because TRUEPPM_ALLOW_WILDCARD_HOSTS=true is set."
    )

# Warn (not refuse) on an empty TRUEPPM_FRONTEND_BASE_URL (#4188). Unlike the
# guards above, an empty value is a legitimate zero-config default for a
# single-origin install, so this never raises — but the trueppm.W001 deploy
# check it mirrors (core.security_checks.check_frontend_base_url) only fires
# under `manage.py check --deploy`, which gunicorn/asgi workers never run
# (same reasoning as every guard above). Logging it here at import time is the
# only signal a plain `docker run`/systemd/non-Helm deploy gets that its
# workspace-invite emails have no accept link.
_frontend_base_url_warnings = validate_frontend_base_url(FRONTEND_BASE_URL, debug=DEBUG)
for _frontend_base_url_warning in _frontend_base_url_warnings:
    logging.getLogger(_SETTINGS_LOGGER_NAME).warning(str(_frontend_base_url_warning.msg))

SECRET_KEY = env("SECRET_KEY")  # required; no default in prod

# Refuse to boot with a weak SECRET_KEY (#566, PYSEC-2025-183).
# Django's system-check registry only fires under `manage.py check`; gunicorn
# and asgi workers do not run checks at startup, so the failure must be
# raised at settings import time to actually stop a broken deploy.
_secret_key_errors = validate_secret_key(SECRET_KEY, debug=DEBUG)
if _secret_key_errors:
    raise RuntimeError(_REFUSING_TO_START + "; ".join(str(e.msg) for e in _secret_key_errors))

# Dedicated JWT signing key (#2247). base.py already derived JWT_SIGNING_KEY from
# the SECRET_KEY env var; re-derive it here against the prod-required SECRET_KEY so
# the binding is explicit and cannot drift, and mirror the value into SIMPLE_JWT.
# Then refuse to boot on a weak *explicit* key — an unset key inherits the
# already-validated SECRET_KEY, so validate_signing_key returns clean for it.
JWT_SIGNING_KEY = env("JWT_SIGNING_KEY", default=SECRET_KEY)
SIMPLE_JWT["SIGNING_KEY"] = JWT_SIGNING_KEY
_signing_key_errors = validate_signing_key(JWT_SIGNING_KEY, SECRET_KEY, debug=DEBUG)
if _signing_key_errors:
    raise RuntimeError(_REFUSING_TO_START + "; ".join(str(e.msg) for e in _signing_key_errors))

# Zero-downtime rotation fallbacks (#3406): every entry gets the same strength /
# format check as its primary; a malformed one refuses to boot rather than being
# silently ignored (which would sign users out or strand credentials mid-rotation).
_fallback_errors = [
    *validate_secret_key_fallbacks(SECRET_KEY_FALLBACKS, debug=DEBUG),
    *validate_signing_key_fallbacks(JWT_SIGNING_KEY_FALLBACKS, debug=DEBUG),
    *validate_integration_encryption_key_fallbacks(
        INTEGRATION_ENCRYPTION_KEY_FALLBACKS, debug=DEBUG
    ),
]
if _fallback_errors:
    raise RuntimeError(_REFUSING_TO_START + "; ".join(str(e.msg) for e in _fallback_errors))

# The metrics scrape token is a static credential on an internet-facing route, so a
# guessable or malformed one stops the boot. Unset is fine: the feature is then off.
_metrics_token_errors = validate_metrics_token(
    TRUEPPM_METRICS_TOKEN,
    TRUEPPM_METRICS_TOKEN_FALLBACKS,
    other_secrets=(
        SECRET_KEY,
        *SECRET_KEY_FALLBACKS,
        JWT_SIGNING_KEY,
        *JWT_SIGNING_KEY_FALLBACKS,
        INTEGRATION_ENCRYPTION_KEY,
        *INTEGRATION_ENCRYPTION_KEY_FALLBACKS,
    ),
    debug=DEBUG,
)
if _metrics_token_errors:
    raise RuntimeError(_REFUSING_TO_START + "; ".join(str(e.msg) for e in _metrics_token_errors))

# Persistent connections for production load.
DATABASES["default"]["CONN_MAX_AGE"] = 600

# Security headers.
SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")

# The host is NOT taken from the proxy, and that asymmetry with the line above is
# deliberate (#3515). Django defaults both of these to False; stating them keeps
# the file from inheriting a position it never took.
#
# Why the scheme is trusted and the host is not:
#
#   * X-Forwarded-Proto carries information the app cannot obtain any other way —
#     the container always speaks plain HTTP on :8000, so without the header
#     every request looks insecure. Its failure mode here is contained: the
#     Secure flags on the session, CSRF and refresh cookies are hardcoded True
#     above and in base.py rather than derived from is_secure(), so a spoofed
#     value does not downgrade a cookie.
#
#   * X-Forwarded-Host carries nothing new. Every proxy this project ships
#     preserves the original Host (`proxy_set_header Host $host` in
#     nginx/app.conf.template, app-http.conf.template, demo.conf.template,
#     packages/web/nginx.conf and the chart's web ConfigMap), and none of them
#     sets or strips X-Forwarded-Host. Turning this on would therefore trust a
#     header whose only author in every supported topology is the client: Host is
#     the edge's routing key, so a value that does not route never arrives, while
#     X-Forwarded-Host routes fine and would be believed anyway. That is a strict
#     widening of who can steer request.build_absolute_uri(), and it buys nothing.
#
# The premise True would need — "the proxy is the sole ingress path" — is also not
# something the chart enforces: templates/networkpolicy.yaml restricts the bundled
# datastore pods only, and the admin docs hand API-pod ingress restriction to the
# operator. Do not flip this without also closing that gap and stripping the
# header at every edge.
#
# An operator whose proxy genuinely rewrites Host does not need this switch:
# TRUEPPM_PUBLIC_API_BASE_URL pins the origin for both request-derived absolute
# URLs (the OIDC redirect_uri and the inbound Git-webhook URL), which is a value
# they control rather than a belief about a header they cannot verify.
USE_X_FORWARDED_HOST = False
USE_X_FORWARDED_PORT = False
SECURE_HSTS_SECONDS = 31536000
SECURE_HSTS_INCLUDE_SUBDOMAINS = True
# Off unless the operator says so (#3784): `preload` asserts a submission to the
# browser preload list that is hard to undo and that only they can have made.
SECURE_HSTS_PRELOAD = env.bool("TRUEPPM_SECURE_HSTS_PRELOAD", default=False)
# Declared rather than inherited from Django's default (#3784). API responses are
# never legitimately framed, and the web tier already sends DENY for the SPA.
X_FRAME_OPTIONS = "DENY"
SESSION_COOKIE_SECURE = True
CSRF_COOKIE_SECURE = True
SECURE_CONTENT_TYPE_NOSNIFF = True
SECURE_REFERRER_POLICY = "same-origin"
# HTTP→HTTPS redirect is opt-in: many deploys terminate TLS at the ingress and
# speak plain HTTP to the app (incl. the k8s liveness/readiness probes that hit
# /health/ and /edition/), where an unconditional redirect would break them.
# Operators that expose the app directly over TLS opt in via env; the probe
# paths stay exempt so they keep working over plain HTTP either way.
SECURE_SSL_REDIRECT = env.bool("TRUEPPM_SECURE_SSL_REDIRECT", default=False)
SECURE_REDIRECT_EXEMPT = [r"^api/v1/health/$", r"^api/v1/readyz$", r"^api/v1/edition/$"]

# Trip-wire for the writes_disabled escape below (#3925, ADR-1197): refuse to
# boot if TRUEPPM_DEMO_READ_ONLY claims every unsafe request is refused but
# DemoReadOnlyMiddleware — the thing that actually refuses them — is not in
# MIDDLEWARE. Runs BEFORE the attachment-storage guard trusts that claim, so a
# future refactor that drops the middleware while the env var lingers fails
# loudly here instead of silently reopening #775. A normal, non-demo chart
# never sets TRUEPPM_DEMO_READ_ONLY, so this never fires there.
_demo_enforcement_errors = validate_demo_read_only_enforcement(
    demo_read_only=DEMO_READ_ONLY, middleware=MIDDLEWARE
)
if _demo_enforcement_errors:
    raise RuntimeError(_REFUSING_TO_START + "; ".join(str(e.msg) for e in _demo_enforcement_errors))

# Refuse to boot when task attachments would land on ephemeral local disk in a
# containerized deploy (#775) — same import-time enforcement as the SECRET_KEY
# guard, since gunicorn/asgi workers never run `manage.py check`. Passing
# MEDIA_ROOT extends the guard to the opted-in case (#3184): before this the
# opt-in was an unverified claim, and the deployment it described — no MEDIA_ROOT
# at all, on a read-only root filesystem — booted clean and then EROFS'd on the
# first upload. writes_disabled is the ADR-1197 escape: the interactive/share-link
# demo modes have neither a writable media path nor storage credentials on
# purpose, and DemoReadOnlyMiddleware — just PROVEN present above, not merely
# assumed — already refuses every upload before it can reach storage.
_storage_errors = validate_attachment_storage(
    STORAGES["default"]["BACKEND"],
    debug=DEBUG,
    allow_local=ALLOW_LOCAL_ATTACHMENT_STORAGE,
    media_root=MEDIA_ROOT,
    writes_disabled=DEMO_READ_ONLY,
)
if _storage_errors:
    raise RuntimeError(_REFUSING_TO_START + "; ".join(str(e.msg) for e in _storage_errors))

# Refuse to boot without a valid integration encryption key (#1002). The key
# encrypts integration PATs at rest; without this guard a missing/malformed key
# only surfaces as a 500 on the first PAT connect, long after deploy. Same
# import-time enforcement as the SECRET_KEY and storage guards above.
_integration_key_errors = validate_integration_encryption_key(
    INTEGRATION_ENCRYPTION_KEY, debug=DEBUG
)
if _integration_key_errors:
    raise RuntimeError(_REFUSING_TO_START + "; ".join(str(e.msg) for e in _integration_key_errors))

# Refuse to boot when the soft-delete retention window is 0 (#3186). 0 sets the
# purge cutoff to the present moment, so the next tick HARD-deletes every
# trashed project and all of its children via CASCADE — irreversibly, with no
# tombstone. The API has always refused this value
# (RetentionPolicyWriteSerializer.value is min_value=1); the env var had no
# floor, and the chart's own comment told operators to set exactly this "to keep
# the default". Same import-time posture as the guards above, since asgi workers
# never run `manage.py check`.
_retention_errors = validate_project_soft_delete_retention(
    TRUEPPM_PROJECT_SOFT_DELETE_RETENTION_DAYS
)
if _retention_errors:
    raise RuntimeError(_REFUSING_TO_START + "; ".join(str(e.msg) for e in _retention_errors))

# Refuse to boot when DATABASE_URL has no sslmode parameter in a non-DEBUG
# deployment (#1550). Without sslmode=require the connection falls back to
# whatever the server negotiates, which may be plaintext — the same fail-closed
# posture as the SECRET_KEY (#566), attachment-storage (#775), and integration-
# key (#1002) guards above, since gunicorn/asgi workers never run
# `manage.py check`. Operators terminating TLS at the proxy/sidecar layer (where
# the app-to-DB link is already encrypted) opt in via
# TRUEPPM_ALLOW_UNENCRYPTED_DB=true and keep the warning instead.
#
# DATABASE_DIRECT_URL (#2275) gets the same rule: behind a pooler it is the one
# connection that reaches the real database straight, so leaving it without
# sslmode would reopen exactly the plaintext hop this guard closes on DATABASE_URL.
for _db_url_var in ("DATABASE_URL", "DATABASE_DIRECT_URL"):
    _db_url_raw: str = env(_db_url_var, default="")
    if not _db_url_raw:
        continue
    _db_url_qs = urllib.parse.parse_qs(urllib.parse.urlparse(_db_url_raw).query)
    if "sslmode" in _db_url_qs:
        continue
    if ALLOW_UNENCRYPTED_DB:
        logging.getLogger(_SETTINGS_LOGGER_NAME).warning(
            "%s does not include sslmode=require. "
            "Database connections may use unencrypted transport. "
            "Proceeding because TRUEPPM_ALLOW_UNENCRYPTED_DB=true is set; "
            "ensure TLS is enforced at the network layer.",
            _db_url_var,
        )
    else:
        raise RuntimeError(
            f"Refusing to start: {_db_url_var} does not include sslmode=require "
            "in a non-DEBUG environment; database connections may use "
            f"unencrypted transport. Set sslmode=require in {_db_url_var}, or set "
            "TRUEPPM_ALLOW_UNENCRYPTED_DB=true if TLS is enforced at the network "
            "layer."
        )

# Refuse to boot on a placeholder datastore credential (#3176). Compose's
# ``${DB_PASSWORD:?...}`` only asserts the variable is non-empty, and .env.example
# shipped ``change-me`` — so the documented copy-paste path produced a deploy in which
# SECRET_KEY, the attachment backend, the integration key and sslmode were all validated
# and the database/cache passwords were not. Same import-time enforcement as the guards
# above, for the same reason: gunicorn/asgi workers never run ``manage.py check``.
_service_cred_errors = validate_service_credentials(
    DATABASES["default"].get("PASSWORD"),
    urllib.parse.urlparse(REDIS_URL or "").password,
    debug=DEBUG,
)
if _service_cred_errors:
    raise RuntimeError(_REFUSING_TO_START + "; ".join(str(e.msg) for e in _service_cred_errors))
