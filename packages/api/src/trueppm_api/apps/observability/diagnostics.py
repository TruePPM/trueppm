"""The diagnostic bundle an operator may attach to a bug report (#2398, ADR-1767).

One JSON document about this instance's shape: versions, migration state, record counts,
queue posture, recent error signatures and a few settings. It exists to be posted in
public, so :data:`SCHEMA` is the trust boundary. :func:`build_bundle` collects raw values
and passes them through :func:`conform`, which emits only the keys ``SCHEMA`` names and
only values that satisfy that key's check. No free text satisfies any check: a string is a
version number, a known edition, a commit hash, a timestamp, or the name of a module,
migration or exception class that exists in this image's own packages.

**Nothing here transmits.** The module returns a dict. It reads the instance's own
PostgreSQL and Valkey, opens no other connection, writes no file and has no setting.

Changing ``SCHEMA`` (any key added, removed or redefined) means: bump
:data:`SCHEMA_VERSION`, update the field table in ``administration/diagnostics.md`` and the
pinned list in ``test_diagnostics.py``, and add a changelog fragment.
"""

from __future__ import annotations

import builtins
import importlib.util
import json
import logging
import platform
import re
import sys
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any, cast

from django.apps import apps
from django.conf import settings
from django.db import connection, transaction
from django.db.migrations.autodetector import MigrationAutodetector
from django.db.migrations.loader import MigrationLoader
from django.db.migrations.questioner import NonInteractiveMigrationQuestioner
from django.db.migrations.state import ProjectState
from django.utils import timezone

logger = logging.getLogger(__name__)

SCHEMA_VERSION = 1

#: Packages whose module paths, line numbers and exception classes may be named. All are
#: published source. Anything else (a site's own plugin, a private package) is omitted,
#: because its name can identify an organization.
KNOWN_PACKAGES = (
    "trueppm_api",
    "trueppm_scheduler",
    "django",
    "rest_framework",
    "channels",
    "celery",
    "kombu",
    "redis",
    "psycopg",
)

_ERROR_ROWS_SCANNED = 200
_ERROR_SIGNATURES = 10
_FRAMES_PER_SIGNATURE = 5
_BROKER_TIMEOUT_SECONDS = 2.0

OTHER_EXCEPTION = "other"

_NUMERIC_VERSION = re.compile(r"\d+(\.\d+){0,3}")
# A suffix outside this list (``0.5.0+acme``) is a private build label, not a version.
_APP_VERSION = re.compile(r"\d+\.\d+\.\d+([-.]?(alpha|beta|rc|a|b|dev|post)[-.]?\d*)*")
_SHA = re.compile(r"[0-9a-f]{7,40}")
_MIGRATION = re.compile(r"\d{4}_\w+")
_TIMESTAMP = re.compile(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ")
_FRAME = re.compile(r'^\s*File "([^"\n]+)", line (\d{1,9})\b', re.MULTILINE)
_EXCEPTION_LINE = re.compile(r"^([A-Za-z_][\w.]*)(?::|$)")


@dataclass(frozen=True)
class Leaf:
    """One emitted value: its JSON type and the check it must pass to be emitted."""

    json_type: str
    check: Callable[[Any], bool]


@dataclass(frozen=True)
class Rows:
    """A list of objects, each reduced to ``fields``."""

    fields: Mapping[str, Leaf | Rows]


def _matches(pattern: re.Pattern[str]) -> Callable[[Any], bool]:
    return lambda v: isinstance(v, str) and pattern.fullmatch(v) is not None


def _is_known_module(value: Any) -> bool:
    return isinstance(value, str) and _module_file(value) is not None


def _is_known_exception(value: Any) -> bool:
    return value == OTHER_EXCEPTION or (
        isinstance(value, str) and _resolve_exception(value) is not None
    )


def _is_own_app(value: Any) -> bool:
    return value in _own_app_labels()


# ``bool`` is an ``int``; a flag landing in a count is a bug, not a count.
INT = Leaf("integer", lambda v: isinstance(v, int) and not isinstance(v, bool))
BOOL = Leaf("boolean", lambda v: isinstance(v, bool))
NUMERIC_VERSION = Leaf("string", _matches(_NUMERIC_VERSION))
APP_VERSION = Leaf("string", _matches(_APP_VERSION))
EDITION = Leaf("string", lambda v: v in ("community", "enterprise"))
SHA = Leaf("string", _matches(_SHA))
TIMESTAMP = Leaf("string", _matches(_TIMESTAMP))
OWN_APP = Leaf("string", _is_own_app)
MIGRATION = Leaf("string", _matches(_MIGRATION))
MODULE = Leaf("string", _is_known_module)
EXCEPTION = Leaf("string", _is_known_exception)

#: Settings that change behavior, by Django setting name. Booleans and integers only.
SETTINGS_FIELDS: Mapping[str, Leaf] = {
    "DEBUG": BOOL,
    "RATE_LIMIT_ENABLED": BOOL,
    "VALKEY_SENTINEL_MODE": BOOL,
    "TRUEPPM_MCP_ENABLED": BOOL,
    "TRUEPPM_PUBLIC_BOARD_SHARING_ENABLED": BOOL,
    "TRUEPPM_READYZ_ALLOW_DB_AHEAD": BOOL,
    "SCHEDULER_SELFCHECK_ENABLED": BOOL,
    "MC_SIMULATION_CAP": INT,
    "MC_TASK_CAP": INT,
    "SCHEDULE_TASK_CEILING": INT,
    "WHATIF_RECOMPUTE_MAX_TASKS": INT,
    "TRUEPPM_BEAT_STALE_SECONDS": INT,
    "TRUEPPM_SYNC_BATCH_MAX_ROWS": INT,
    "TRUEPPM_SYNC_PULL_PAGE_SIZE": INT,
    "TRUEPPM_PROJECT_SOFT_DELETE_RETENTION_DAYS": INT,
}

#: Every value the bundle can carry. This is the allowlist.
SCHEMA: Mapping[str, Any] = {
    "schema_version": INT,
    "generated_at": TIMESTAMP,
    "versions": {
        "trueppm": APP_VERSION,
        "edition": EDITION,
        "build_sha": SHA,
        "python": NUMERIC_VERSION,
        "postgresql": NUMERIC_VERSION,
        "valkey": NUMERIC_VERSION,
    },
    "migrations": {
        "models_match_migrations": BOOL,
        "database_ahead": BOOL,
        "heads": Rows({"app": OWN_APP, "head": MIGRATION, "unapplied": INT}),
    },
    "counts": {
        "projects": INT,
        "tasks": INT,
        "dependencies": INT,
        "resources": INT,
        "sprints": INT,
        "customized_boards": INT,
    },
    "queues": {
        "default_queue_depth": INT,
        "heavy_queue_depth": INT,
        "beat_heartbeat_age_seconds": INT,
        "schedule_outbox_pending": INT,
        "schedule_outbox_dead": INT,
        "workflow_outbox_pending": INT,
        "workflow_outbox_dead": INT,
        "dead_letter_parked": INT,
    },
    "telemetry_export": {
        "enabled": BOOL,
        "configured": BOOL,
        "traces_last_export_age_seconds": INT,
        "metrics_last_export_age_seconds": INT,
    },
    "error_signatures": Rows(
        {
            "exception": EXCEPTION,
            "occurrences": INT,
            "last_seen_age_seconds": INT,
            "frames": Rows({"module": MODULE, "line": INT}),
        }
    ),
    "settings": SETTINGS_FIELDS,
}


def conform(value: Any, rule: Any) -> Any:
    """Reduce ``value`` to what ``rule`` allows.

    A key the schema does not name is dropped, a value that fails its check becomes
    ``None``, and a key the schema names but the input lacks is emitted as ``None``, so
    every bundle has the same shape.
    """
    if isinstance(rule, Leaf):
        return value if value is not None and rule.check(value) else None
    if isinstance(rule, Rows):
        if not isinstance(value, list):
            return []
        return [conform(row, rule.fields) for row in value]
    source = value if isinstance(value, dict) else {}
    # Named by key only: the value is what must not be repeated.
    for key in source.keys() - rule.keys():
        logger.warning("diagnostics: dropped unlisted key %r", key)
    return {key: conform(source.get(key), child) for key, child in rule.items()}


def build_bundle() -> dict[str, Any]:
    """Collect the bundle. Read-only; every value has passed :data:`SCHEMA`.

    A section that cannot be read (Valkey down, a table missing) comes back as nulls
    rather than failing the bundle, because that is when an operator needs one.
    """
    raw: dict[str, Any] = {
        "schema_version": SCHEMA_VERSION,
        "generated_at": timezone.now().strftime("%Y-%m-%dT%H:%M:%SZ"),
        "settings": {name: getattr(settings, name, None) for name in SETTINGS_FIELDS},
    }
    broker = _section("broker", _broker)
    raw["versions"] = {**_section("versions", _versions), "valkey": broker.pop("version", None)}
    raw["migrations"] = _section("migrations", _migrations)
    raw["counts"] = _section("counts", _counts)
    raw["queues"] = {**_section("queues", _queues), **broker}
    raw["telemetry_export"] = _section("telemetry_export", _telemetry_export)
    raw["error_signatures"] = _section("error_signatures", _error_signatures).get("rows", [])
    return cast("dict[str, Any]", conform(raw, SCHEMA))


def render_bundle(bundle: dict[str, Any]) -> str:
    """The bundle as the exact text that is reviewed and saved."""
    return json.dumps(bundle, indent=2)


def _section(name: str, read: Callable[[], dict[str, Any]]) -> dict[str, Any]:
    try:
        # A savepoint, so one failed query does not poison the queries after it.
        with transaction.atomic():
            return read()
    except Exception:
        logger.warning("diagnostics: section %s could not be read", name, exc_info=True)
        return {}


def _versions() -> dict[str, Any]:
    with connection.cursor() as cursor:
        cursor.execute("SHOW server_version_num")
        number = int(cursor.fetchone()[0])
    return {
        "trueppm": settings.TRUEPPM_VERSION,
        "edition": settings.TRUEPPM_EDITION,
        "build_sha": settings.TRUEPPM_BUILD_SHA,
        "python": platform.python_version(),
        # 160004 is 16.4. ``server_version`` also names the distribution build.
        "postgresql": f"{number // 10000}.{number % 10000}",
    }


def _broker() -> dict[str, Any]:
    from trueppm_api.core import valkey
    from trueppm_api.core.celery_queues import DEFAULT_QUEUE

    heavy = next(
        (r["queue"] for r in settings.CELERY_TASK_ROUTES.values() if r["queue"] != DEFAULT_QUEUE),
        None,
    )
    client = valkey.client(
        valkey.DB_CELERY,
        socket_timeout=_BROKER_TIMEOUT_SECONDS,
        socket_connect_timeout=_BROKER_TIMEOUT_SECONDS,
    )
    try:
        info = cast("dict[str, Any]", client.info("server"))
        return {
            "version": info.get("valkey_version") or info.get("redis_version"),
            "default_queue_depth": client.llen(DEFAULT_QUEUE),
            # Null when the install does not split its queues.
            "heavy_queue_depth": client.llen(heavy) if heavy else None,
        }
    finally:
        client.close()


@lru_cache(maxsize=1)
def _own_app_labels() -> frozenset[str]:
    return frozenset(
        config.label for config in apps.get_app_configs() if config.name.startswith("trueppm_api.")
    )


@lru_cache(maxsize=1)
def _models_match_migrations() -> bool:
    """What ``makemigrations --check`` would say. A property of the image, so cached."""
    loader = MigrationLoader(None)
    changes = MigrationAutodetector(
        loader.project_state(),
        ProjectState.from_apps(apps),
        NonInteractiveMigrationQuestioner(dry_run=True),
    ).changes(graph=loader.graph)
    return _own_app_labels().isdisjoint(changes)


def _migrations() -> dict[str, Any]:
    from trueppm_api.apps.observability.selectors import _has_migrations_unknown_to_image

    loader = MigrationLoader(connection)
    unapplied: dict[str, int] = {}
    for app, name in loader.graph.nodes:
        if (app, name) not in loader.applied_migrations:
            unapplied[app] = unapplied.get(app, 0) + 1
    return {
        "models_match_migrations": _models_match_migrations(),
        "database_ahead": _has_migrations_unknown_to_image(loader),
        "heads": [
            {"app": app, "head": name, "unapplied": unapplied.get(app, 0)}
            for app, name in sorted(loader.graph.leaf_nodes())
            if app in _own_app_labels()
        ],
    }


def _counts() -> dict[str, Any]:
    from trueppm_api.apps.projects.models import (
        BoardColumnConfig,
        Dependency,
        Project,
        Sprint,
        Task,
    )
    from trueppm_api.apps.resources.models import Resource

    return {
        "projects": Project.objects.filter(is_deleted=False).count(),
        "tasks": Task.objects.filter(is_deleted=False).count(),
        "dependencies": Dependency.objects.filter(is_deleted=False).count(),
        "resources": Resource.objects.filter(is_deleted=False).count(),
        "sprints": Sprint.objects.filter(is_deleted=False).count(),
        # Every project has a board; only a customized one has a row to count.
        "customized_boards": BoardColumnConfig.objects.count(),
    }


def _queues() -> dict[str, Any]:
    from trueppm_api.apps.observability.models import BeatHeartbeat
    from trueppm_api.apps.scheduling.models import (
        FailedTask,
        FailedTaskStatus,
        ScheduleRequest,
        ScheduleRequestStatus,
    )
    from trueppm_api.apps.workflow_engine.models import WorkflowOutboxRow, WorkflowOutboxStatus

    beat = BeatHeartbeat.objects.order_by("-last_heartbeat").first()
    schedule = ScheduleRequest.objects
    workflow = WorkflowOutboxRow.objects
    return {
        "beat_heartbeat_age_seconds": _age(beat.last_heartbeat) if beat else None,
        "schedule_outbox_pending": schedule.filter(status=ScheduleRequestStatus.PENDING).count(),
        "schedule_outbox_dead": schedule.filter(status=ScheduleRequestStatus.DEAD).count(),
        "workflow_outbox_pending": workflow.filter(status=WorkflowOutboxStatus.PENDING).count(),
        "workflow_outbox_dead": workflow.filter(status=WorkflowOutboxStatus.DEAD).count(),
        "dead_letter_parked": FailedTask.objects.filter(status=FailedTaskStatus.DEAD).count(),
    }


def _telemetry_export() -> dict[str, Any]:
    from trueppm_api.apps.observability.otel.export_health import read_export_health

    enabled = settings.TRUEPPM_OTEL_ENABLED
    configured = bool(settings.OTEL_EXPORTER_OTLP_ENDPOINT)
    live: dict[str, Any] = {}
    if enabled and configured:
        live = read_export_health(
            traces_enabled=settings.TRUEPPM_OTEL_TRACES_ENABLED,
            metrics_enabled=settings.TRUEPPM_OTEL_METRICS_ENABLED,
        )
    return {
        "enabled": enabled,
        "configured": configured,
        "traces_last_export_age_seconds": live.get("traces", {}).get("last_success_age_seconds"),
        "metrics_last_export_age_seconds": live.get("metrics", {}).get("last_success_age_seconds"),
    }


def _error_signatures() -> dict[str, Any]:
    """The most recent distinct failures of background tasks, as class and code location.

    A stored traceback carries source lines, absolute paths and the exception message, and
    a message routinely quotes user data. Only the class and (module, line) pairs are read
    out of it: the class must resolve in :data:`KNOWN_PACKAGES`, and the line must lie
    inside a module file that exists there. A message that imitates a whole traceback block
    can still name such a location, so a frame is evidence, not proof; it cannot carry text
    or a number larger than the named file's line count.
    """
    from trueppm_api.apps.scheduling.models import FailedTask

    signatures: dict[tuple[Any, ...], dict[str, Any]] = {}
    recent = FailedTask.objects.order_by("-last_failed_at").values_list(
        "exception_type", "traceback", "last_failed_at"
    )[:_ERROR_ROWS_SCANNED]
    for exception_type, text, failed_at in recent:
        exception = _exception_name(exception_type, text)
        frames = _known_frames(text)
        key = (exception, *frames)
        if key in signatures:
            signatures[key]["occurrences"] += 1
        elif len(signatures) < _ERROR_SIGNATURES:
            signatures[key] = {
                "exception": exception,
                "occurrences": 1,
                "last_seen_age_seconds": _age(failed_at),
                "frames": [{"module": module, "line": line} for module, line in frames],
            }
    return {"rows": list(signatures.values())}


def _age(moment: Any) -> int:
    return max(0, int((timezone.now() - moment).total_seconds()))


def _known_frames(text: str) -> list[tuple[str, int]]:
    """The innermost frames that lie in a known package, outermost first."""
    # A chained exception prints its causes first; the last block is the one raised.
    last = text.rsplit("Traceback (most recent call last):", 1)[-1]
    # Frames and their source lines are indented. The first unindented line is the
    # exception line, and everything from there on is the message.
    stack: list[str] = []
    for row in last.lstrip("\n").splitlines():
        if not row[:1].isspace():
            break
        stack.append(row)
    frames = [
        (module, int(line))
        for path, line in _FRAME.findall("\n".join(stack))
        if (module := _module_for_path(path)) is not None and 1 <= int(line) <= _line_count(module)
    ]
    return frames[-_FRAMES_PER_SIGNATURE:]


@lru_cache(maxsize=1024)
def _line_count(module: str) -> int:
    source = _module_file(module)
    return len(source.read_bytes().splitlines()) if source else 0


def _module_for_path(path: str) -> str | None:
    parts = Path(path).parts
    for index in range(len(parts) - 1, -1, -1):
        if parts[index] in KNOWN_PACKAGES:
            module = ".".join((*parts[index:-1], Path(parts[-1]).stem)).removesuffix(".__init__")
            return module if _module_file(module) else None
    return None


@lru_cache(maxsize=1024)
def _module_file(module: str) -> Path | None:
    """The source file of ``module`` if it exists in a known package, without importing it."""
    root, *rest = module.split(".")
    if root not in KNOWN_PACKAGES or not all(part.isidentifier() for part in rest):
        return None
    spec = importlib.util.find_spec(root)
    for location in (spec.submodule_search_locations or []) if spec else []:
        base = Path(location).joinpath(*rest)
        for candidate in (base.with_suffix(".py"), base / "__init__.py"):
            if candidate.is_file():
                return candidate
    return None


def _exception_name(exception_type: str, text: str) -> str:
    """The dotted class name, or :data:`OTHER_EXCEPTION` when it is not a known class."""
    name = exception_type.rsplit(".", 1)[-1]
    for line in reversed(text.splitlines()):
        match = _EXCEPTION_LINE.match(line)
        if match and match[1].rsplit(".", 1)[-1] == name and _resolve_exception(match[1]):
            return match[1]
    return OTHER_EXCEPTION


def _resolve_exception(dotted: str) -> type[BaseException] | None:
    module, _, name = dotted.rpartition(".")
    if module and module.split(".")[0] not in KNOWN_PACKAGES:
        return None
    # Looked up, never imported: a class this process has not loaded reads as "other".
    owner = sys.modules.get(module) if module else builtins
    found = getattr(owner, name, None)
    return found if isinstance(found, type) and issubclass(found, BaseException) else None
