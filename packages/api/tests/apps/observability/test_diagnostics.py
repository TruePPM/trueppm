"""The diagnostic bundle (#2398, ADR-1767): what it may carry, who may have it, and that
building it talks to nothing but this instance's own database and Valkey."""

from __future__ import annotations

import json
import re
import secrets
import socket
import stat
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.management import CommandError, call_command
from django.test import override_settings
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.observability import diagnostics
from trueppm_api.apps.observability.diagnostics import SCHEMA, Leaf, Rows, build_bundle, conform
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_LEGACY_FULL,
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    Project,
    Task,
)
from trueppm_api.apps.resources.models import Resource
from trueppm_api.apps.scheduling.models import FailedTask
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole
from trueppm_api.core import valkey

User = get_user_model()
URL = "/api/v1/health/diagnostics/"

pytestmark = pytest.mark.django_db

#: Every value the bundle can carry, pinned. Adding, removing or redefining one is a schema
#: change: bump SCHEMA_VERSION, edit this list and the table in
#: administration/diagnostics.md, and add a changelog fragment.
PINNED_VERSION = 1
PINNED_FIELDS = [
    "schema_version integer",
    "generated_at string",
    "versions.trueppm string",
    "versions.edition string",
    "versions.build_sha string",
    "versions.python string",
    "versions.postgresql string",
    "versions.valkey string",
    "migrations.models_match_migrations boolean",
    "migrations.database_ahead boolean",
    "migrations.heads[].app string",
    "migrations.heads[].head string",
    "migrations.heads[].unapplied integer",
    "counts.projects integer",
    "counts.tasks integer",
    "counts.dependencies integer",
    "counts.resources integer",
    "counts.sprints integer",
    "counts.customized_boards integer",
    "queues.default_queue_depth integer",
    "queues.heavy_queue_depth integer",
    "queues.beat_heartbeat_age_seconds integer",
    "queues.schedule_outbox_pending integer",
    "queues.schedule_outbox_dead integer",
    "queues.workflow_outbox_pending integer",
    "queues.workflow_outbox_dead integer",
    "queues.dead_letter_parked integer",
    "telemetry_export.enabled boolean",
    "telemetry_export.configured boolean",
    "telemetry_export.traces_last_export_age_seconds integer",
    "telemetry_export.metrics_last_export_age_seconds integer",
    "error_signatures[].exception string",
    "error_signatures[].occurrences integer",
    "error_signatures[].last_seen_age_seconds integer",
    "error_signatures[].frames[].module string",
    "error_signatures[].frames[].line integer",
    "settings.DEBUG boolean",
    "settings.RATE_LIMIT_ENABLED boolean",
    "settings.VALKEY_SENTINEL_MODE boolean",
    "settings.TRUEPPM_MCP_ENABLED boolean",
    "settings.TRUEPPM_PUBLIC_BOARD_SHARING_ENABLED boolean",
    "settings.TRUEPPM_READYZ_ALLOW_DB_AHEAD boolean",
    "settings.SCHEDULER_SELFCHECK_ENABLED boolean",
    "settings.MC_SIMULATION_CAP integer",
    "settings.MC_TASK_CAP integer",
    "settings.SCHEDULE_TASK_CEILING integer",
    "settings.WHATIF_RECOMPUTE_MAX_TASKS integer",
    "settings.TRUEPPM_BEAT_STALE_SECONDS integer",
    "settings.TRUEPPM_SYNC_BATCH_MAX_ROWS integer",
    "settings.TRUEPPM_SYNC_PULL_PAGE_SIZE integer",
    "settings.TRUEPPM_PROJECT_SOFT_DELETE_RETENTION_DAYS integer",
]


def _fields(rule: Any, path: str = "") -> list[str]:
    if isinstance(rule, Leaf):
        return [f"{path} {rule.json_type}"]
    if isinstance(rule, Rows):
        return _fields(rule.fields, f"{path}[]")
    return [
        field
        for key, child in rule.items()
        for field in _fields(child, f"{path}.{key}" if path else key)
    ]


def _client(**user_fields: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(
        user=User.objects.create_user(username=secrets.token_hex(6), password="pw", **user_fields)
    )
    return client


# --- the allowlist ----------------------------------------------------------------------


def test_the_allowlist_is_exactly_the_pinned_fields() -> None:
    assert _fields(SCHEMA) == PINNED_FIELDS
    assert diagnostics.SCHEMA_VERSION == PINNED_VERSION


def test_the_admin_page_documents_every_field_and_no_other() -> None:
    page = (
        Path(__file__).parents[5]
        / "packages/website/src/content/docs/administration/diagnostics.md"
    ).read_text()
    rows = re.findall(r"^\| `([^`]+)` \| (string|integer|boolean) \|", page, re.MULTILINE)
    assert [f"{name} {kind}" for name, kind in rows] == PINNED_FIELDS


def test_an_unlisted_key_or_a_wrong_typed_value_never_gets_through() -> None:
    raw = {
        "schema_version": 1,
        "surprise": "Dana Whitfield",
        "counts": {"projects": "Northwind ERP", "tasks": True, "owner": "dana"},
        "versions": {
            "trueppm": "0.5.0+northwind",
            "edition": "northwind",
            "build_sha": "northwind-build",
            "python": "3.12.1 on db01.northwind.example",
        },
        "migrations": {"heads": [{"app": "northwind_sso", "head": "0001_initial"}]},
        "error_signatures": [
            {
                "exception": "northwind.Failure",
                "frames": [{"module": "trueppm_api.northwind", "line": 3}],
            }
        ],
        "settings": {"SECRET_KEY": "s3cret", "MC_TASK_CAP": "northwind"},
    }
    out = conform(raw, SCHEMA)
    text = json.dumps(out).lower()
    for leaked in ("northwind", "dana", "s3cret", "surprise", "secret_key"):
        assert leaked not in text
    assert out["counts"]["tasks"] is None  # a flag is not a count
    assert out["schema_version"] == 1


def test_every_section_is_filled_from_the_live_instance() -> None:
    Project.objects.create(
        name="P", start_date=date(2026, 1, 1), calendar=Calendar.objects.create()
    )
    bundle = build_bundle()
    assert bundle["counts"]["projects"] == 1
    assert bundle["versions"]["postgresql"] and bundle["versions"]["python"]
    assert bundle["migrations"]["models_match_migrations"] is True
    assert bundle["migrations"]["database_ahead"] is False
    heads = {row["app"]: row for row in bundle["migrations"]["heads"]}
    assert re.match(r"\d{4}_", heads["projects"]["head"])
    assert heads["projects"]["unapplied"] == 0
    assert bundle["queues"]["schedule_outbox_pending"] is not None
    assert bundle["settings"]["SCHEDULE_TASK_CEILING"] is not None


def test_a_section_that_cannot_be_read_is_null_not_an_error(monkeypatch: Any) -> None:
    def down(*_a: Any, **_k: Any) -> Any:
        raise ConnectionError("db01.northwind.example refused")

    monkeypatch.setattr("trueppm_api.core.valkey.client", down)
    monkeypatch.setattr(diagnostics, "_counts", down)
    bundle = build_bundle()
    assert bundle["queues"]["default_queue_depth"] is None
    assert bundle["versions"]["valkey"] is None
    assert bundle["counts"]["projects"] is None
    assert bundle["queues"]["dead_letter_parked"] == 0  # the later queries still ran
    assert "northwind" not in json.dumps(bundle)


# --- what must never appear -------------------------------------------------------------


@pytest.fixture
def realistic_instance() -> list[str]:
    """An instance full of identifying data. Returns strings that must not be emitted."""
    User.objects.create_user(
        username="dana.whitfield",
        email="dana.whitfield@northwind.example",
        first_name="Dana",
        last_name="Whitfield",
        password="pw",
    )
    project = Project.objects.create(
        name="Northwind ERP Cutover",
        start_date=date(2026, 1, 1),
        calendar=Calendar.objects.create(name="Northwind Plant Calendar"),
    )
    task = Task.objects.create(project=project, name="Migrate payroll ledger", duration=3)
    Resource.objects.create(name="Priya Raman", email="priya@northwind.example")
    message = (
        "could not reach db01.northwind.example for Dana Whitfield\n"
        '  File "/srv/trueppm_api/northwind_plugin.py", line 7, in payroll\n'
        "northwind.PayrollError: ledger token tppm_live_abc123"
    )
    FailedTask.objects.create(
        task_name="northwind.sync",
        task_id="t1",
        args=[str(project.pk), "Migrate payroll ledger"],
        kwargs={"password": "hunter2"},
        exception_type="OperationalError",
        exception_message=message,
        traceback=(
            "Traceback (most recent call last):\n"
            '  File "/home/dana/venv/lib/python3.12/site-packages/django/db/utils.py", line 91, '
            "in __exit__\n"
            "    raise dj_exc_value.with_traceback(traceback) from exc_value\n"
            '  File "/srv/northwind/plugins/payroll.py", line 12, in run\n'
            "    connect(password='hunter2')\n"
            f"django.db.utils.OperationalError: {message}\n"
        ),
    )
    FailedTask.objects.create(
        task_name="northwind.sync",
        task_id="t2",
        exception_type="PayrollError",
        exception_message="x",
        traceback="northwind.PayrollError: x",
    )
    return [
        "northwind",
        "dana",
        "whitfield",
        "priya",
        "raman",
        "payroll",
        "ledger",
        "hunter2",
        "tppm_live",
        "db01",
        "/srv",
        "/home",
        "site-packages",
        "with_traceback",
        "@",
        "://",
        str(project.pk),
        str(task.pk),
    ]


@override_settings(
    TRUEPPM_VERSION="0.5.0+northwind",
    TRUEPPM_BUILD_SHA="northwind-build-7",
    TRUEPPM_EDITION="northwind",
    OTEL_EXPORTER_OTLP_ENDPOINT="https://otel.northwind.example:4317",
    MC_TASK_CAP="northwind",
)
def test_nothing_that_identifies_a_person_org_host_or_work_item(
    realistic_instance: list[str],
) -> None:
    bundle = build_bundle()
    text = json.dumps(bundle).lower()
    assert [s for s in realistic_instance if s.lower() in text] == []
    # The evidence is still there: what broke and where, without what it was handling.
    assert bundle["error_signatures"] == [
        {
            "exception": "other",
            "occurrences": 1,
            "last_seen_age_seconds": bundle["error_signatures"][0]["last_seen_age_seconds"],
            "frames": [],
        },
        {
            "exception": "django.db.utils.OperationalError",
            "occurrences": 1,
            "last_seen_age_seconds": bundle["error_signatures"][1]["last_seen_age_seconds"],
            "frames": [{"module": "django.db.utils", "line": 91}],
        },
    ]
    assert bundle["counts"]["tasks"] == 1


@pytest.mark.parametrize(
    "text",
    [
        # After the exception line: the message imitating one more frame.
        "Traceback (most recent call last):\n"
        '  File "/x/django/db/utils.py", line 91, in run\n'
        "    raise error\n"
        "ValueError: bad\n"
        '  File "/x/django/db/utils.py", line 12\n',
        # A line number the named file does not have, in the real stack or an imitated one.
        "Traceback (most recent call last):\n"
        '  File "/x/django/db/utils.py", line 91, in run\n'
        '  File "/x/django/db/utils.py", line 5551234567, in run\n'
        '  File "/x/django/db/utils.py", line 0, in run\n'
        "ValueError: bad\n",
    ],
)
def test_an_imitated_frame_gives_nothing(text: str) -> None:
    assert diagnostics._known_frames(text) == [("django.db.utils", 91)]


def test_a_real_failure_is_reduced_to_class_module_and_line() -> None:
    from trueppm_api.apps.scheduling.deadletter import record_failed_task

    secret = "Dana Whitfield"
    for n in range(2):
        try:
            conform({}, {secret: object()})[secret].boom  # noqa: B018
        except AttributeError as exc:
            record_failed_task("x", f"id-{n}", [secret], {"name": secret}, exc)
    (row,) = build_bundle()["error_signatures"]
    assert row["exception"] == "AttributeError"
    assert row["occurrences"] == 2
    assert {f["module"] for f in row["frames"]} == {"trueppm_api.apps.observability.diagnostics"}
    assert "Whitfield" not in json.dumps(row)


# --- no connection leaves the instance --------------------------------------------------


@pytest.fixture
def connections(monkeypatch: Any) -> list[Any]:
    """Every address Python code tries to connect to. The attempt itself is refused.

    Recorded rather than only raised, because a section swallows its own errors. psycopg
    connects through libpq and is not seen here; it is the instance's own database.
    """
    attempts: list[Any] = []

    def refuse(_sock: Any, address: Any) -> None:
        attempts.append(address)
        raise ConnectionRefusedError("blocked by test")

    monkeypatch.setattr(socket.socket, "connect", refuse)
    monkeypatch.setattr(socket.socket, "connect_ex", refuse)
    return attempts


def test_building_the_bundle_connects_only_to_the_instances_own_valkey(
    connections: list[Any], settings: Any
) -> None:
    settings.OTEL_EXPORTER_OTLP_ENDPOINT = "http://192.0.2.10:4317"
    build_bundle()
    assert connections, "the queue probe did not run, so this test proves nothing"
    own = valkey.client(valkey.DB_CELERY).connection_pool.connection_kwargs
    allowed = {
        info[4][:2]
        for info in socket.getaddrinfo(own["host"], own["port"], type=socket.SOCK_STREAM)
    }
    assert {address[:2] for address in connections} <= allowed


def test_with_the_broker_stubbed_no_socket_is_opened_at_all(
    connections: list[Any], monkeypatch: Any
) -> None:
    monkeypatch.setattr(diagnostics, "_broker", lambda: {"default_queue_depth": 4})
    assert build_bundle()["queues"]["default_queue_depth"] == 4
    assert connections == []


def test_there_is_no_setting_for_it() -> None:
    from django.conf import settings

    assert [name for name in dir(settings) if "DIAGNOSTIC" in name.upper()] == []


# --- who may have it --------------------------------------------------------------------


def test_only_the_install_operator_may_read_it() -> None:
    assert APIClient().get(URL).status_code == 401

    member = _client()
    assert member.get(URL).status_code == 403

    # Self-grantable by creating a project, so it must not be enough.
    owner = User.objects.create_user(username="owner", password="pw", is_staff=True)
    project = Project.objects.create(
        name="P", start_date=date(2026, 1, 1), calendar=Calendar.objects.create()
    )
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    WorkspaceMembership.objects.create(
        workspace=Workspace.load(), user=owner, role=WorkspaceRole.OWNER
    )
    client = APIClient()
    client.force_authenticate(user=owner)
    assert client.get(URL).status_code == 403

    response = _client(is_superuser=True).get(URL)
    assert response.status_code == 200
    assert response["Cache-Control"] == "no-store"
    assert list(response.json()) == list(SCHEMA)


@pytest.mark.parametrize(
    ("scope", "refusal"),
    # A full token authenticates and is refused by the view. An agent's read token is
    # turned away earlier: it is accepted only on routes that opt in to it.
    [(SCOPE_LEGACY_FULL, 403), (SCOPE_MCP_READ, 401)],
)
def test_an_operators_api_token_is_refused(scope: str, refusal: int) -> None:
    operator = User.objects.create_user(username="op", password="pw", is_superuser=True)
    raw = TOKEN_PREFIX + secrets.token_hex(32)
    ApiToken.objects.create(
        owner=operator,
        name="t",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        scopes=[scope],
        created_by=operator,
        expires_at=timezone.now() + timedelta(days=30),
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    response = client.get(URL)
    assert response.status_code == refusal


@override_settings(DEMO_READ_ONLY=True)
def test_a_read_only_demo_refuses_even_an_operator() -> None:
    response = _client(is_superuser=True).get(URL)
    assert response.status_code == 403
    assert response.json()["code"] == "demo_read_only"


# --- manage.py diagnostics dump ---------------------------------------------------------


def test_dump_prints_the_whole_bundle(capsys: Any) -> None:
    call_command("diagnostics", "dump")
    assert list(json.loads(capsys.readouterr().out)) == list(SCHEMA)


def test_dump_shows_the_payload_before_it_writes_the_file(
    capsys: Any, monkeypatch: Any, tmp_path: Path
) -> None:
    target = tmp_path / "bundle.json"
    shown: list[str] = []

    def answer(reply: str) -> Any:
        def ask(_prompt: str) -> str:
            assert not target.exists()
            shown.append(capsys.readouterr().out)
            return reply

        return ask

    monkeypatch.setattr("builtins.input", answer("n"))
    call_command("diagnostics", "dump", "--output", str(target))
    assert not target.exists()

    monkeypatch.setattr("builtins.input", answer("y"))
    call_command("diagnostics", "dump", "--output", str(target))
    assert target.read_text() == shown[-1]
    assert stat.S_IMODE(target.stat().st_mode) == 0o600

    monkeypatch.setattr("builtins.input", lambda _prompt: "y")
    with pytest.raises(CommandError, match="File exists"):
        call_command("diagnostics", "dump", "--output", str(target))


def test_dump_to_a_file_needs_someone_to_ask(monkeypatch: Any, tmp_path: Path) -> None:
    def no_terminal(_prompt: str) -> str:
        raise EOFError

    monkeypatch.setattr("builtins.input", no_terminal)
    target = tmp_path / "bundle.json"
    with pytest.raises(CommandError, match="Nothing was written"):
        call_command("diagnostics", "dump", "--output", str(target))
    assert not target.exists()
