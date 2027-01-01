"""Health endpoints for Beat liveness + dead-letter observability (ADR-0081, ADR-0084)."""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from django.conf import settings
from django.db.models import Count
from django.http import HttpResponse
from django.utils import timezone
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import OpenApiResponse, extend_schema, inline_serializer
from rest_framework import serializers, status
from rest_framework.decorators import (
    api_view,
    authentication_classes,
    permission_classes,
    throttle_classes,
)
from rest_framework.permissions import AllowAny
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import ScopedRateThrottle, SimpleRateThrottle
from rest_framework.views import APIView

from trueppm_api.apps.access.permissions import IsNotTokenAuthenticated, IsWorkspaceOperator
from trueppm_api.apps.observability.diagnostics import SCHEMA, Leaf, Rows, build_bundle
from trueppm_api.apps.observability.models import BeatHeartbeat, PurgeRun
from trueppm_api.apps.observability.scrape_auth import (
    METRICS_AUTHENTICATION_CLASSES,
    IsMetricsScraperOrWorkspaceOperator,
)
from trueppm_api.apps.observability.selectors import (
    get_readiness,
    get_system_health,
    notification_email_signals,
)
from trueppm_api.apps.observability.serializers import (
    PurgeRunQueuedSerializer,
    PurgeRunRequestSerializer,
    RetentionImpactQuerySerializer,
    RetentionImpactSerializer,
    RetentionStateSerializer,
    RetentionUpdateSerializer,
    TelemetryTestExportResultSerializer,
)
from trueppm_api.apps.observability.services import (
    apply_retention_update,
    compute_impact,
    get_retention_state,
    run_telemetry_test_export,
    start_purge_run,
)
from trueppm_api.apps.scheduling.models import FailedTask, FailedTaskStatus
from trueppm_api.core.demo_read_only import DEMO_READ_ONLY_CODE
from trueppm_api.core.schema_fields import open_object_field
from trueppm_api.core.throttling import ReadyzRateThrottle

# Matches trueppm_api.apps.observability.tasks._SINGLETON_KEY — the single row.
_SINGLETON_KEY = 1

# Prometheus 0.0.4 text exposition content type. Hard-coded rather than importing
# prometheus_client — no metrics client is a dependency (ADR-0084).
_PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8"

_DEAD_LETTER_METRIC = "trueppm_task_dead_letter_parked"

# Outbound-email health gauges (#2886). Before these, no Prometheus rule in the
# chart referenced email at all — the only email-failure signal in the product was
# the System Health card, which an operator has to be looking at. Served as
# Prometheus text exposition on the same pattern as the dead-letter gauge (derived
# on read from committed rows, so a value recorded by the Celery worker is visible
# from the web process) and kept in sync with the chart's PromQL by
# scripts/check-helm-metric-names.py.
_EMAIL_FAILED_METRIC = "trueppm_email_sends_failed_recent"
_EMAIL_SENT_METRIC = "trueppm_email_sends_delivered_recent"
_EMAIL_QUEUED_AGING_METRIC = "trueppm_email_queue_aging"
_EMAIL_TRANSPORT_UNAVAILABLE_METRIC = "trueppm_email_transport_unavailable"


# ADR-1460 (#4888): agent-token refusals by the constraint that fired.
_MCP_REFUSALS_METRIC = "trueppm_mcp_refusals_recent"


def _escape_label_value(value: str) -> str:
    """Escape a Prometheus label value (backslash, double-quote, newline)."""
    return value.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


@extend_schema(
    summary="Readiness probe (dependency-aware)",
    description=(
        'Returns **200** with `{"status": "ok", "checks": {...}, "migration_state": '
        '"in_sync"}` only when every hard dependency answers a live round-trip: the '
        "primary database (a bounded `SELECT 1`), the Valkey/Redis cache (a "
        "write-then-read), and the migration state. Returns **503** with the failing "
        "dependency marked `fail` otherwise. The migration check keeps a rolling "
        "upgrade from routing traffic to a pod whose schema and code disagree, in "
        "both directions: `migration_state` is `behind` when this image ships "
        "migrations the database has not applied (mid-upgrade), `ahead` when the "
        "database records migrations this image does not ship (the image was rolled "
        "back without restoring the schema), `unknown` when the check itself failed, "
        "and `in_sync` otherwise. `ahead` is not a data-compatibility verdict — a "
        "downgrade across a destructive migration still needs a restore from backup — "
        "and an operator performing a classified additive-only rollback can re-open "
        "readiness for it with `TRUEPPM_READYZ_ALLOW_DB_AHEAD` without hiding the "
        "reported state. "
        "Unlike the shallow `/api/v1/health/` liveness probe — which always returns "
        "200 while the process is up — this endpoint gates a pod out of the Service's "
        "endpoints when its database or cache is dead. No authentication required, so "
        "kubelet can call it; the body carries only coarse `ok`/`fail` per dependency "
        "plus the coarse migration-state enum, and never any connection string, host, "
        "migration name, or driver error text. Rate-limited on its own scope "
        "(`TRUEPPM_THROTTLE_READYZ_RATE`, generous by default) rather than exempted "
        "from throttling entirely, because unlike `/health/` it does real database "
        "and cache work per call (#2820)."
    ),
    responses={
        200: inline_serializer(
            "ReadyzResponse",
            {
                "status": serializers.CharField(),
                "checks": serializers.DictField(child=serializers.CharField()),
                "migration_state": serializers.CharField(),
            },
        ),
        503: OpenApiResponse(description="One or more dependencies are unavailable."),
    },
    auth=[],
    tags=["meta"],
)
@api_view(["GET"])
@permission_classes([AllowAny])
@throttle_classes([ReadyzRateThrottle])
def readyz(_request: Request) -> Response:
    """Report dependency-aware readiness for Kubernetes readiness/startup probes.

    Deliberately unauthenticated: kubelet issues probe requests with no
    credentials, and the dependency-aware ``/health/system/`` endpoint is
    ``IsWorkspaceOperator``-gated (superuser only, #4009) so it cannot serve as a
    probe (#1894). Safe to expose
    because the response is coarse — ``ok``/``fail`` per dependency plus a
    four-value ``migration_state`` enum, with no infrastructure detail — and the
    probes themselves are read-only round-trips.

    ``migration_state`` is additive (#2806): ``checks`` keeps its existing keys and
    ``ok``/``fail`` values, so a probe or scraper reading only ``status``/``checks``
    is unaffected.

    Rate-limited on its own scope (``ReadyzRateThrottle``, #2820) instead of the
    full throttle exemption ``/health/``/``/edition/`` get: unlike those two this
    view does a real database and cache round-trip per call, so an unauthenticated
    caller who reaches the pod IP directly (the probe path bypasses the Ingress)
    must not be able to drive unbounded load with zero rate limit.
    """
    ready, checks, migration_state = get_readiness()
    return Response(
        {
            "status": "ok" if ready else "fail",
            "checks": checks,
            "migration_state": migration_state,
        },
        status=status.HTTP_200_OK if ready else status.HTTP_503_SERVICE_UNAVAILABLE,
    )


@extend_schema(
    summary="Celery Beat heartbeat status",
    description=(
        "Returns the last recorded Celery Beat heartbeat and whether it is stale "
        "(older than TRUEPPM_BEAT_STALE_SECONDS). Responds **200** when fresh and "
        "**503** when stale or never recorded, so status-code-driven monitoring "
        "(e.g. a Blackbox probe with a bearer token) can alert without parsing the "
        "body. Requires the metrics token or a workspace operator (superuser) account "
        "— it exposes operational state. Basic unauthenticated liveness lives at `/api/v1/health/`."
    ),
    responses={
        200: inline_serializer(
            "BeatHealthResponse",
            {
                "last_heartbeat": serializers.DateTimeField(allow_null=True),
                "stale": serializers.BooleanField(),
            },
        ),
        503: OpenApiResponse(description="Heartbeat is stale or has never been recorded."),
    },
    tags=["meta"],
)
@api_view(["GET"])
@authentication_classes(METRICS_AUTHENTICATION_CLASSES)
@permission_classes([IsMetricsScraperOrWorkspaceOperator])
def beat_health(_request: Request) -> Response:
    """Report Beat liveness for admin diagnostics and token-auth monitoring.

    Staleness is computed on read so the endpoint works precisely when Beat and
    the workers are down — the one detector that survives total task-infra death.
    """
    row = BeatHeartbeat.objects.filter(singleton_key=_SINGLETON_KEY).first()
    if row is None:
        return Response(
            {"last_heartbeat": None, "stale": True},
            status=status.HTTP_503_SERVICE_UNAVAILABLE,
        )

    age_seconds = (timezone.now() - row.last_heartbeat).total_seconds()
    stale = age_seconds > settings.TRUEPPM_BEAT_STALE_SECONDS
    return Response(
        {"last_heartbeat": row.last_heartbeat, "stale": stale},
        status=status.HTTP_503_SERVICE_UNAVAILABLE if stale else status.HTTP_200_OK,
    )


@extend_schema(
    summary="Dead-letter parked-task metrics (Prometheus)",
    description=(
        "Prometheus 0.0.4 text exposition of permanently dead-lettered Celery "
        "tasks currently awaiting operator action, labelled by `task_name`. "
        "Derived on read from the `FailedTask` table — no metrics client or "
        "scrape agent runs in-process (ADR-0084). A gauge, not a counter: the "
        "value falls when a task is dismissed, retried, or purged. Requires the "
        "metrics token (`TRUEPPM_METRICS_TOKEN`), which is the credential to scrape "
        "with, or a workspace operator (superuser) account. The "
        "OSS receiver also emits a structured WARNING log line per new dead-letter, so "
        "log-based alerting works without scraping this endpoint."
    ),
    responses={
        (200, "text/plain"): OpenApiResponse(
            response=OpenApiTypes.STR, description="Prometheus text-format dead-letter gauge."
        ),
    },
    tags=["meta"],
)
@api_view(["GET"])
@authentication_classes(METRICS_AUTHENTICATION_CLASSES)
@permission_classes([IsMetricsScraperOrWorkspaceOperator])
def dead_letter_metrics(_request: Request) -> HttpResponse:
    """Expose the parked dead-letter gauge in Prometheus text format.

    Cross-process correct: the count is read from committed `FailedTask` rows,
    so it reflects dead-letters recorded by the Celery worker even though this
    endpoint is served by the web process (an in-process counter would not).
    """
    rows = (
        FailedTask.objects.filter(status=FailedTaskStatus.DEAD)
        .values("task_name")
        .annotate(n=Count("id"))
        .order_by("task_name")
    )

    lines = [
        f"# HELP {_DEAD_LETTER_METRIC} Permanently dead-lettered Celery tasks "
        "currently awaiting operator action, by task name.",
        f"# TYPE {_DEAD_LETTER_METRIC} gauge",
    ]
    for row in rows:
        label = _escape_label_value(row["task_name"])
        lines.append(f'{_DEAD_LETTER_METRIC}{{task_name="{label}"}} {row["n"]}')

    body = "\n".join(lines) + "\n"
    return HttpResponse(body, content_type=_PROMETHEUS_CONTENT_TYPE)


@extend_schema(
    summary="Outbound-email health metrics (Prometheus)",
    description=(
        "Prometheus 0.0.4 text exposition of outbound-email health, so a dead SMTP "
        "relay pages someone instead of waiting to be noticed on the System Health "
        "page (#2886). Four gauges, all derived on read from committed state — no "
        "metrics client or scrape agent runs in-process (ADR-0084):\n\n"
        "- `trueppm_email_sends_failed_recent` — notification emails that "
        "permanently failed (attempts exhausted) in the last hour.\n"
        "- `trueppm_email_sends_delivered_recent` — notification emails delivered in "
        "the last hour. Paired with the above, `failed > 0 and delivered == 0` is the "
        "dead-relay fingerprint.\n"
        "- `trueppm_email_queue_aging` — emails still queued more than an hour after "
        "the notification was created, i.e. the drain is not completing rows at all.\n"
        "- `trueppm_email_transport_unavailable` — `1` when the workspace has an SMTP "
        "transport configured whose stored credential will not decrypt, so no mail "
        "can be sent until an operator re-enters it; `0` otherwise.\n\n"
        "Requires the metrics token (`TRUEPPM_METRICS_TOKEN`), which is the credential "
        "to scrape with, or a workspace operator (superuser) account. Needs its own "
        "scrape job — these are not OTLP metrics."
    ),
    responses={
        (200, "text/plain"): OpenApiResponse(
            response=OpenApiTypes.STR, description="Prometheus text-format outbound-email gauges."
        ),
    },
    tags=["meta"],
)
@api_view(["GET"])
@authentication_classes(METRICS_AUTHENTICATION_CLASSES)
@permission_classes([IsMetricsScraperOrWorkspaceOperator])
def email_metrics(_request: Request) -> HttpResponse:
    """Expose the outbound-email health gauges in Prometheus text format.

    Cross-process correct for the same reason the dead-letter gauge is: every value
    is read from committed rows (or, for the transport gauge, from the stored
    ciphertext plus the live encryption key), so a failure recorded by the Celery
    worker is visible from the web process serving this endpoint.
    """
    from trueppm_api.apps.notifications.email_backend import TRANSPORT_UNDECRYPTABLE

    signals = notification_email_signals()
    unavailable = 1 if signals["transport"] == TRANSPORT_UNDECRYPTABLE else 0

    gauges: list[tuple[str, str, int]] = [
        (
            _EMAIL_FAILED_METRIC,
            "Notification emails that permanently failed to send in the last hour.",
            int(signals["failed_recent"]),
        ),
        (
            _EMAIL_SENT_METRIC,
            "Notification emails successfully delivered in the last hour.",
            int(signals["sent_recent"]),
        ),
        (
            _EMAIL_QUEUED_AGING_METRIC,
            "Notification emails still queued more than an hour after creation.",
            int(signals["queued_aging"]),
        ),
        (
            _EMAIL_TRANSPORT_UNAVAILABLE_METRIC,
            "1 when the configured SMTP credential cannot be decrypted, else 0.",
            unavailable,
        ),
    ]

    lines: list[str] = []
    for name, help_text, value in gauges:
        lines.extend(
            [
                f"# HELP {name} {help_text}",
                f"# TYPE {name} gauge",
                f"{name} {value}",
            ]
        )

    body = "\n".join(lines) + "\n"
    return HttpResponse(body, content_type=_PROMETHEUS_CONTENT_TYPE)


_SIGNAL_BLOCK = {
    "type": "object",
    "properties": {
        "state": {"type": "string"},
        "last_success_at": {"type": "string", "nullable": True},
        "last_success_age_seconds": {"type": "integer", "nullable": True},
        "items_per_window": {"type": "integer"},
        "last_error": {"type": "string", "nullable": True},
        "last_error_at": {"type": "string", "nullable": True},
        "pods_reporting": {"type": "integer"},
    },
}

# ``{available: false}`` when export is off or the store is unreachable, otherwise the
# aggregated block, so every key but ``available`` is optional.
TelemetryLiveField = open_object_field(
    "TelemetryLiveField",
    {
        "available": {"type": "boolean"},
        "window_seconds": {"type": "integer"},
        "pods_reporting": {"type": "integer"},
        "traces": _SIGNAL_BLOCK,
        "metrics": _SIGNAL_BLOCK,
    },
    help_text="Live OTLP export health; `{available: false}` when off.",
)


class SystemHealthClientAddressSerializer(serializers.Serializer[Any]):
    """How the calling request's address resolved (``describe_client_address``)."""

    num_proxies = serializers.IntegerField(allow_null=True)
    resolved = serializers.CharField(allow_null=True)
    remote_addr = serializers.CharField(allow_null=True)
    forwarded_for = serializers.ListField(child=serializers.CharField())
    forwarded_for_entries = serializers.IntegerField()
    status = serializers.CharField()
    detail = serializers.CharField()


@extend_schema(
    summary="System health overview (operator dashboard)",
    description=(
        "Aggregated, read-only snapshot of the durable-execution layer for the "
        "workspace-admin System Health dashboard (#692, ADR-0172): five component "
        "status cards (outbox dispatcher, Celery Beat, dead-letter alerting, "
        "notification dispatcher, retention purge), the Beat heartbeat panel and "
        "configured schedule, a dead-letter summary, the read-only retention "
        "configuration, and the read-only telemetry (OpenTelemetry exporter) "
        "posture — export enabled flag, endpoint, protocol, sampler, and per-signal "
        "toggles (never the OTLP headers, which carry the export token), and the "
        "security posture — whether rate limiting is on, and `client_address`: "
        "which address the per-IP throttles keyed THIS request on under "
        "`TRUEPPM_NUM_PROXIES`, with the raw peer and `X-Forwarded-For` chain it "
        "was resolved from and a `status` verdict, so an operator can check the "
        "proxy-depth setting against the path their own request took, and "
        "`board_events`: a cheap planner estimate of the WebSocket replay buffer's "
        "row count (`estimated_rows`, null if never analyzed) and `total_bytes` so "
        "an operator can see it grow. Composes "
        "existing committed state and settings — no payloads or task "
        "arguments are exposed here. Always responds 200 with statuses in the body "
        "(unlike `/health/beat/`, which is a 200/503 probe). Requires a workspace "
        "operator (superuser) account."
    ),
    responses={
        200: inline_serializer(
            "SystemHealthResponse",
            {
                "generated_at": serializers.DateTimeField(),
                "components": serializers.ListField(child=serializers.DictField()),
                "beat": inline_serializer(
                    "SystemHealthBeat",
                    {
                        "last_heartbeat": serializers.DateTimeField(allow_null=True),
                        "seconds_since": serializers.IntegerField(allow_null=True),
                        "stale": serializers.BooleanField(),
                        "stale_threshold_seconds": serializers.IntegerField(),
                    },
                ),
                "scheduled_tasks": serializers.ListField(child=serializers.DictField()),
                "dead_letter": inline_serializer(
                    "SystemHealthDeadLetter",
                    {
                        "parked": serializers.IntegerField(),
                        "oldest_age_seconds": serializers.IntegerField(allow_null=True),
                        "top_cause": serializers.CharField(allow_null=True),
                        "by_status": serializers.DictField(child=serializers.IntegerField()),
                    },
                ),
                "retention": serializers.ListField(child=serializers.DictField()),
                "telemetry": inline_serializer(
                    "SystemHealthTelemetry",
                    {
                        "enabled": serializers.BooleanField(),
                        "endpoint": serializers.CharField(allow_blank=True),
                        "endpoint_configured": serializers.BooleanField(),
                        "protocol": serializers.CharField(),
                        "service_name": serializers.CharField(),
                        "service_version": serializers.CharField(),
                        "edition": serializers.CharField(),
                        "traces_enabled": serializers.BooleanField(),
                        "metrics_enabled": serializers.BooleanField(),
                        "sampler": serializers.CharField(),
                        "sampler_arg": serializers.CharField(allow_blank=True),
                        "live": TelemetryLiveField(),
                    },
                ),
                "security": inline_serializer(
                    "SystemHealthSecurity",
                    {
                        "rate_limiting_enabled": serializers.BooleanField(),
                        "client_address": SystemHealthClientAddressSerializer(
                            required=False,
                            help_text="How the calling request's address resolved (#4020).",
                        ),
                    },
                ),
                "board_events": inline_serializer(
                    "SystemHealthBoardEvents",
                    {
                        "table": serializers.CharField(),
                        "estimated_rows": serializers.IntegerField(allow_null=True),
                        "total_bytes": serializers.IntegerField(allow_null=True),
                    },
                ),
            },
        ),
    },
    tags=["meta"],
)
@api_view(["GET"])
@permission_classes([IsWorkspaceOperator])
def system_health(request: Request) -> Response:
    """Return the aggregated System Health overview payload.

    All figures are read from committed rows, so they reflect work done by the
    Celery worker and Beat processes even though this is served by the web
    process. Safe to poll on the dashboard's 10 s refresh — see
    ``observability.selectors.get_system_health`` for the query budget.
    """
    return Response(get_system_health(request))


@extend_schema(
    methods=["GET"],
    summary="Retention policy editor state",
    description=(
        "Returns the editable retention policy for the six operational tables "
        "(event history, task runs, webhook deliveries, import requests, sync "
        "batches, soft-deleted projects) with estimated row counts and sizes, the "
        "purge schedule, and the "
        "seven most recent purge runs. Row counts and sizes are PostgreSQL "
        "estimates. Workspace operators tune these from Settings → System health → "
        "Retention & purge (ADR-0173). Requires a workspace operator (superuser) "
        "account."
    ),
    responses={200: RetentionStateSerializer},
    tags=["meta"],
)
@extend_schema(
    methods=["PATCH"],
    summary="Update retention policy and schedule",
    description=(
        "Persist retention-window overrides and/or the purge schedule, then return "
        "the refreshed editor state. Lowering a window makes more data purge-eligible "
        "on the next run — irreversible. Requires a workspace operator (superuser) "
        "account."
    ),
    request=RetentionUpdateSerializer,
    responses={200: RetentionStateSerializer},
    tags=["meta"],
)
@api_view(["GET", "PATCH"])
@permission_classes([IsWorkspaceOperator])
def retention_settings(request: Request) -> Response:
    """Read or update the retention policy + schedule (ADR-0173 §G).

    Overrides layer over the ADR-0081 settings defaults — an absent override means
    the deployment's configured default is used, so behaviour is unchanged until an
    operator saves a value here.
    """
    if request.method == "PATCH":
        serializer = RetentionUpdateSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        apply_retention_update(serializer.validated_data)

    return Response(RetentionStateSerializer(get_retention_state()).data)


@extend_schema(
    summary="Estimate purge impact at a proposed retention window",
    description=(
        "Returns how many rows (and best-effort bytes) would become purge-eligible "
        "for `key` at the proposed `value` (its native unit — days, or hours for sync "
        "batches). A pure count: nothing is deleted. Backs the dirty-state "
        "irreversibility warning when an operator lowers a window. Requires a "
        "workspace operator (superuser) account."
    ),
    parameters=[RetentionImpactQuerySerializer],
    responses={200: RetentionImpactSerializer},
    tags=["meta"],
)
@api_view(["GET"])
@permission_classes([IsWorkspaceOperator])
def retention_impact(request: Request) -> Response:
    """Count rows that would become purge-eligible at a proposed window."""
    query = RetentionImpactQuerySerializer(data=request.query_params)
    query.is_valid(raise_exception=True)
    rows, eligible_bytes = compute_impact(
        query.validated_data["key"], query.validated_data["value"]
    )
    return Response({"eligible_rows": rows, "eligible_bytes": eligible_bytes})


@extend_schema(
    summary="Run a purge now (or dry-run)",
    description=(
        "Dispatch the retention purge coordinator across all six operational tables. "
        "`dry_run=true` counts eligible rows without deleting. Best-effort dispatch: "
        "returns 202 with the new run's id; the run completes asynchronously and "
        "appears in the recent-runs log. Requires a workspace operator (superuser) "
        "account."
    ),
    request=PurgeRunRequestSerializer,
    responses={202: PurgeRunQueuedSerializer},
    tags=["meta"],
)
@api_view(["POST"])
@permission_classes([IsWorkspaceOperator])
def retention_runs(request: Request) -> Response:
    """Queue a manual purge or dry-run; returns 202 with the run id (ADR-0173 §G).

    Rejects with 409 when a run started within the coordinator's lock window is
    still in progress — an end-to-end single-flight guard on top of the worker-side
    Redis lock, so a rapid double-click can't mint duplicate runs. The window bound
    (not "any RUNNING row") prevents a worker that died mid-run from blocking all
    future runs with a permanently-RUNNING orphan.
    """
    in_flight_cutoff = timezone.now() - timedelta(seconds=settings.RETENTION_PURGE_INFLIGHT_SECONDS)
    if PurgeRun.objects.filter(
        state=PurgeRun.State.RUNNING, started_at__gte=in_flight_cutoff
    ).exists():
        return Response(
            {"detail": "A purge run is already in progress."},
            status=status.HTTP_409_CONFLICT,
        )

    serializer = PurgeRunRequestSerializer(data=request.data)
    serializer.is_valid(raise_exception=True)
    run = start_purge_run(dry_run=serializer.validated_data["dry_run"])
    return Response(
        {"queued": True, "run_id": str(run.id)},
        status=status.HTTP_202_ACCEPTED,
    )


class TelemetryTestThrottle(ScopedRateThrottle):
    """Scoped throttle for the telemetry test-export probe (rate ``telemetry_test``).

    Bounds how often an admin can trigger an outbound canary / reachability probe,
    so the button can't be looped to pin request workers against a dead collector
    (each call holds a worker for up to TELEMETRY_TEST_EXPORT_TIMEOUT_SECONDS).

    ``ScopedRateThrottle`` normally reads its scope from ``view.throttle_scope``,
    but this is a function-based ``@api_view`` that cannot carry that attribute, so
    the scope is bound from this class instead (mirrors ``MonteCarloRunThrottle``,
    #1552). Without this override ``self.scope`` resolves to ``None`` and the
    throttle silently no-ops.
    """

    scope = "telemetry_test"

    def allow_request(self, request: Request, view: APIView) -> bool:
        # Bind the fixed class scope rather than off the view (an @api_view FBV has
        # no throttle_scope), then run the sliding-window check directly via
        # SimpleRateThrottle — deliberately skipping ScopedRateThrottle.allow_request
        # (it re-reads the absent view.throttle_scope). Same resolution as the
        # scheduling app's precedent, honest about the intentional skip.
        self.rate = self.get_rate()
        self.num_requests, self.duration = self.parse_rate(self.rate)
        return SimpleRateThrottle.allow_request(self, request, view)


@extend_schema(
    summary="Test the OpenTelemetry export path",
    description=(
        "Verify OTLP export from inside the app (#2110). When export is enabled it "
        "emits a single synthetic **canary span** (`trueppm.telemetry.canary`) through "
        "a one-off exporter built from the same settings and reports whether the "
        "collector accepted it; when an endpoint is set but export is switched off, it "
        "runs a bounded TCP reachability probe instead. Config is never editable here "
        "(ADR-0223) and the OTLP bearer token is never returned. Takes no request body. "
        "Always responds 200 — the probe outcome (`success` / `reachable` / `failure`) "
        "is in the body. Requires a workspace operator (superuser) account."
    ),
    request=None,
    responses={200: TelemetryTestExportResultSerializer},
    tags=["meta"],
)
@api_view(["POST"])
@permission_classes([IsWorkspaceOperator])
@throttle_classes([TelemetryTestThrottle])
def telemetry_test_export(request: Request) -> Response:
    """Probe the configured OTLP export path and report an honest outcome (#2110).

    Any request body is ignored — the target is read only from settings, which is
    what closes the SSRF surface (the caller chooses nothing). The failure ``detail``
    is a canned sentence, never ``str(exc)``, so a transport error can't leak the
    export bearer token.
    """
    result = run_telemetry_test_export()
    return Response(TelemetryTestExportResultSerializer(result).data)


def _diagnostics_field(name: str, rule: Any) -> serializers.Field[Any, Any, Any, Any]:
    """Declare one ``diagnostics.SCHEMA`` entry, so the OpenAPI shape is the allowlist."""
    if isinstance(rule, Leaf):
        kinds: dict[str, Any] = {
            "integer": serializers.IntegerField,
            "boolean": serializers.BooleanField,
            "string": serializers.CharField,
        }
        leaf: serializers.Field[Any, Any, Any, Any] = kinds[rule.json_type](allow_null=True)
        return leaf
    fields = rule.fields if isinstance(rule, Rows) else rule
    declared: serializers.Field[Any, Any, Any, Any] = inline_serializer(
        name,
        {
            key: _diagnostics_field(f"{name}{key.title().replace('_', '')}", child)
            for key, child in fields.items()
        },
        many=isinstance(rule, Rows),
    )
    return declared


@extend_schema(
    operation_id="diagnostics_bundle",
    summary="Diagnostic bundle for a bug report",
    description=(
        "A document an operator can read, save and attach to a bug report by hand: "
        "versions, migration heads, record counts, queue depths, telemetry export state, "
        "recent error signatures (class, module and line only) and a fixed set of boolean "
        "and integer settings. Built from an allowlist, so it carries no name, address, "
        "URL, credential or work content. The request is answered from this instance's own "
        "database and Valkey, and nothing is sent anywhere. A value that could not be read "
        "is `null`. Requires a workspace operator (superuser) signed in to the app: every "
        "API token is refused, and so is a read-only demo (`code: demo_read_only`)."
    ),
    responses={
        200: _diagnostics_field("DiagnosticsBundle", SCHEMA),
        403: OpenApiResponse(
            description="Not a workspace operator, an API token, or a read-only demo."
        ),
    },
    tags=["meta"],
)
@api_view(["GET"])
@permission_classes([IsWorkspaceOperator, IsNotTokenAuthenticated])
def diagnostics_bundle(_request: Request) -> Response:
    """Return the allowlisted diagnostic bundle (#2398, ADR-1767).

    The demo is refused here because its write fence passes every GET, and a deployment
    with a published login must not serve instance internals whoever the account is.
    """
    if getattr(settings, "DEMO_READ_ONLY", False):
        return Response(
            {
                "detail": "Diagnostics are not available on this read-only demo.",
                "code": DEMO_READ_ONLY_CODE,
            },
            status=status.HTTP_403_FORBIDDEN,
        )
    return Response(build_bundle(), headers={"Cache-Control": "no-store"})


@extend_schema(
    summary="Agent refusal gauges (Prometheus)",
    responses={
        200: OpenApiResponse(
            response=OpenApiTypes.STR,
            description="Refused agent-token requests in the last hour, by constraint.",
        ),
    },
    tags=["meta"],
)
@api_view(["GET"])
@authentication_classes(METRICS_AUTHENTICATION_CLASSES)
@permission_classes([IsMetricsScraperOrWorkspaceOperator])
def mcp_metrics(_request: Request) -> HttpResponse:
    """Expose ``trueppm_mcp_refusals_recent{constraint}``, derived from committed rows."""
    from trueppm_api.apps.agents.services import recent_refusals_by_constraint

    lines = [
        f"# HELP {_MCP_REFUSALS_METRIC} Agent token requests refused in the last hour.",
        f"# TYPE {_MCP_REFUSALS_METRIC} gauge",
    ]
    for constraint, total in sorted(recent_refusals_by_constraint(timedelta(hours=1)).items()):
        label = _escape_label_value(constraint)
        lines.append(f'{_MCP_REFUSALS_METRIC}{{constraint="{label}"}} {total}')
    return HttpResponse("\n".join(lines) + "\n", content_type=_PROMETHEUS_CONTENT_TYPE)
