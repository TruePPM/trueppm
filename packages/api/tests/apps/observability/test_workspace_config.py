"""``dump_workspace_config`` / ``load_workspace_config`` (ADR-1807)."""

from __future__ import annotations

import io
import json
import re
from datetime import date
from pathlib import Path
from typing import Any

import pytest
from allauth.socialaccount.models import SocialApp
from django.apps import apps
from django.contrib.auth import get_user_model
from django.core.management import CommandError, call_command
from django.db import connection, models
from django.test import override_settings
from django.test.utils import CaptureQueriesContext

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.integrations.models import IntegrationCredential
from trueppm_api.apps.notifications.models import WorkspaceEmailSettings
from trueppm_api.apps.notifications.serializers import WorkspaceEmailSettingsSerializer
from trueppm_api.apps.observability.models import RetentionPolicy, RetentionSchedule
from trueppm_api.apps.observability.serializers import (
    RetentionPolicyWriteSerializer,
    RetentionScheduleSerializer,
)
from trueppm_api.apps.observability.workspace_config import (
    EXPORTED,
    NOT_EXPORTED,
    NOT_EXPORTED_TABLES,
    SCHEMA_VERSION,
    build_document,
    render_document,
)
from trueppm_api.apps.projects.models import Calendar, Methodology, Project, Sprint, SprintState
from trueppm_api.apps.resources.models import Resource
from trueppm_api.apps.webhooks.models import Webhook, WebhookDelivery
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    AuditEventType,
    Workspace,
    WorkspaceInvite,
    WorkspaceMembership,
    WorkspaceRole,
)
from trueppm_api.apps.workspace.serializers import WorkspaceSettingsSerializer

pytestmark = pytest.mark.django_db

User = get_user_model()

#: section -> the model and the serializer the API writes it through.
SECTIONS: dict[str, tuple[type[models.Model], Any]] = {
    "workspace": (Workspace, WorkspaceSettingsSerializer),
    "email": (WorkspaceEmailSettings, WorkspaceEmailSettingsSerializer),
    "retention_policy": (RetentionPolicy, RetentionPolicyWriteSerializer),
    "retention_schedule": (RetentionSchedule, RetentionScheduleSerializer),
}

SECRET_COLUMN = re.compile(r"secret|password|token|credential|private|ciphertext|api_?key", re.I)


@pytest.fixture
def operator() -> Any:
    return User.objects.create_user(username="op", password="pw", is_superuser=True)


def _dump() -> dict[str, Any]:
    out = io.StringIO()
    call_command("dump_workspace_config", stdout=out, stderr=io.StringIO())
    document: dict[str, Any] = json.loads(out.getvalue())
    return document


@pytest.fixture
def load(tmp_path: Path) -> Any:
    """Run the load command on a document; returns ``(stdout, stderr)``."""

    def _load(document: Any, *flags: str, actor: str = "op") -> tuple[str, str]:
        path = tmp_path / "config.json"
        path.write_text(document if isinstance(document, str) else json.dumps(document))
        out, err = io.StringIO(), io.StringIO()
        call_command(
            "load_workspace_config", str(path), "--actor", actor, *flags, stdout=out, stderr=err
        )
        return out.getvalue(), err.getvalue()

    return _load


def _document(**workspace: Any) -> dict[str, Any]:
    from django.conf import settings

    return {
        "format": "trueppm-workspace-config",
        "schema_version": SCHEMA_VERSION,
        "product_version": settings.TRUEPPM_VERSION,
        "settings": {"workspace": workspace},
    }


def _retention(**section: Any) -> dict[str, Any]:
    return {**_document(), "settings": {"retention": section}}


# ---------------------------------------------------------------------------
# Every field and table has a decision
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("section", SECTIONS)
def test_every_settings_field_is_exported_or_excluded_with_a_reason(section: str) -> None:
    model, serializer = SECTIONS[section]
    fields = {f.name for f in model._meta.concrete_fields} | set(serializer().fields)
    exported, excluded = set(EXPORTED[section]), set(NOT_EXPORTED[section])

    assert not exported & excluded
    assert fields - exported - excluded == set(), "decide: EXPORTED or NOT_EXPORTED"
    assert (exported | excluded) - fields == set(), "names a field that no longer exists"
    assert all(NOT_EXPORTED[section].values())


@pytest.mark.parametrize("section", ["workspace", "retention_policy", "retention_schedule"])
def test_every_loadable_field_is_writable_through_its_serializer(section: str) -> None:
    fields = SECTIONS[section][1]().fields
    assert [n for n in EXPORTED[section] if fields[n].read_only or fields[n].write_only] == []


def test_every_install_wide_table_is_exported_or_excluded() -> None:
    """A singleton, or a row hanging off the workspace, is configuration until decided."""
    exported = {model._meta.label for model, _ in SECTIONS.values()}
    found = {
        m._meta.label
        for m in apps.get_models()
        if any(f.name == "singleton_key" for f in m._meta.concrete_fields)
        or any(f.related_model is Workspace for f in m._meta.concrete_fields)
    }
    assert len(found) >= 9
    assert found - exported == set(NOT_EXPORTED_TABLES)


# ---------------------------------------------------------------------------
# Secrets
# ---------------------------------------------------------------------------


def test_no_secret_reaches_the_file(operator: Any) -> None:
    sentinel = "S3NT1NEL"
    Workspace.load()
    WorkspaceEmailSettings.load()
    RetentionPolicy.objects.create(key="TASK_RUN_RETENTION_DAYS", value=10)
    RetentionSchedule.objects.create()
    # Every text or binary column of a table the dump reads that it does not export.
    planted = []
    for section, (model, _) in SECTIONS.items():
        for column in model._meta.concrete_fields:
            if column.name in EXPORTED[section] or column.name in ("id", "key"):
                continue
            if isinstance(column, models.BinaryField):
                value: Any = sentinel.encode()
            elif isinstance(column, models.URLField):
                value = f"https://u:{sentinel}@x.test/?t={sentinel}"
            elif isinstance(column, (models.CharField, models.TextField, models.FileField)):
                value = sentinel
            else:
                continue
            model._default_manager.update(**{column.name: value})
            planted.append(f"{section}.{column.name}")
    assert {
        "email.password_ciphertext",
        "email.username",
        "email.bounce_webhook_url",
    } <= set(planted)
    # The exported columns that could still hold one.
    Workspace.objects.update(feedback_url=f"https://u:{sentinel}@help.test/")
    WorkspaceEmailSettings.objects.update(host=f"u:{sentinel}@smtp.test")
    # Secrets in tables the dump has no business reading.
    project = Project.objects.create(name="P", start_date=date(2026, 1, 5))
    Webhook.objects.create(
        project=project,
        url=f"https://x.test/{sentinel}",
        secret_ciphertext=sentinel.encode(),
        events=[],
    )
    IntegrationCredential.objects.create(
        user=operator, provider="gitlab", secret_ciphertext=sentinel.encode(), base_url=sentinel
    )
    SocialApp.objects.create(
        provider="openid_connect", name="idp", client_id=sentinel, secret=sentinel, key=sentinel
    )

    with CaptureQueriesContext(connection) as queries:
        text = render_document(build_document())

    assert sentinel not in text
    assert sentinel.encode().hex() not in text
    read = {t for q in queries for t in re.findall(r'(?:FROM|JOIN) "(\w+)"', q["sql"])}
    assert read == {model._meta.db_table for model, _ in SECTIONS.values()}
    # So every other secret-bearing column in the schema is out of reach, by table.
    unreachable = [
        f"{m._meta.label}.{f.name}"
        for m in apps.get_models()
        if m._meta.db_table not in read
        for f in m._meta.concrete_fields
        if SECRET_COLUMN.search(f.name)
    ]
    assert len(unreachable) > 10


def test_no_exported_name_looks_like_a_secret() -> None:
    names = [f"{s}.{n}" for s, group in EXPORTED.items() for n in group if SECRET_COLUMN.search(n)]
    # A yes or no, never the password.
    assert names == ["email.password_is_set"]


@pytest.mark.parametrize(
    "url",
    [
        "https://user:pw@help.test/",
        "https://help.test/?token=abc",
        "https://help.test/#key=abc",
    ],
)
def test_a_link_that_can_carry_a_credential_is_left_out_by_name(url: str) -> None:
    Workspace.load()
    Workspace.objects.update(feedback_url=url)
    err = io.StringIO()
    out = io.StringIO()
    call_command("dump_workspace_config", stdout=out, stderr=err)
    document = json.loads(out.getvalue())
    assert "feedback_url" not in document["settings"]["workspace"]
    assert list(document["withheld"]) == ["settings.workspace.feedback_url"]
    assert "settings.workspace.feedback_url" in err.getvalue()
    assert url not in out.getvalue() + err.getvalue()


def test_a_plain_link_is_exported() -> None:
    Workspace.load()
    Workspace.objects.update(feedback_url="https://help.test/report")
    document = _dump()
    assert document["settings"]["workspace"]["feedback_url"] == "https://help.test/report"
    assert document["withheld"] == {}


def test_loading_a_link_that_can_carry_a_credential_is_refused_unechoed(
    operator: Any, load: Any
) -> None:
    with pytest.raises(CommandError) as exc:
        load(_document(feedback_url="https://u:hunter2@help.test/"), "--apply")
    assert "feedback_url" in str(exc.value)
    assert "hunter2" not in str(exc.value)


def test_a_credential_link_behind_a_trimmed_character_is_refused_unechoed(
    operator: Any, load: Any
) -> None:
    with pytest.raises(CommandError) as exc:
        load(_document(feedback_url="\u00a0https://u:hunter2@help.test/"), "--apply")
    assert "feedback_url" in str(exc.value)
    assert "hunter2" not in str(exc.value)
    assert not Workspace.objects.filter(feedback_url__contains="hunter2").exists()


# ---------------------------------------------------------------------------
# Dump
# ---------------------------------------------------------------------------


def test_dump_of_a_fresh_install_writes_nothing() -> None:
    document = _dump()
    assert document["settings"]["workspace"]["name"] == "TruePPM Workspace"
    assert document["settings"]["retention"]["policies"] == {}
    assert not Workspace.objects.exists()
    assert not WorkspaceEmailSettings.objects.exists()
    assert not RetentionSchedule.objects.exists()


def test_dump_is_deterministic_sorted_and_versioned(settings: Any) -> None:
    Workspace.load()
    RetentionPolicy.objects.create(key="TASK_RUN_RETENTION_DAYS", value=10)
    RetentionPolicy.objects.create(key="HISTORY_RETENTION_DAYS", value=20, enabled=False)
    first, second = render_document(build_document()), render_document(build_document())
    assert first == second
    document = json.loads(first)
    assert list(document) == sorted(document)
    assert list(document["settings"]["workspace"]) == sorted(EXPORTED["workspace"])
    assert document["schema_version"] == SCHEMA_VERSION
    assert document["product_version"] == settings.TRUEPPM_VERSION
    assert document["settings"]["retention"]["policies"] == {
        "HISTORY_RETENTION_DAYS": {"enabled": False, "value": 20},
        "TASK_RUN_RETENTION_DAYS": {"enabled": True, "value": 10},
    }


def test_dump_values_match_the_api() -> None:
    workspace = Workspace.load()
    workspace.calendar = Calendar.objects.create(name="Std")
    workspace.save()
    served = json.loads(json.dumps(WorkspaceSettingsSerializer(workspace).data, default=str))
    dumped = _dump()["settings"]["workspace"]
    assert dumped == {name: served[name] for name in EXPORTED["workspace"]}
    assert dumped["calendar"] == str(workspace.calendar_id)


# ---------------------------------------------------------------------------
# Load
# ---------------------------------------------------------------------------


def test_dry_run_is_the_default_and_writes_nothing(
    operator: Any, load: Any, django_capture_on_commit_callbacks: Any
) -> None:
    Workspace.load()
    document = _document(name="Staging", currency="EUR")
    document["settings"]["retention"] = {
        "policies": {"TASK_RUN_RETENTION_DAYS": {"enabled": True, "value": 5}}
    }
    with django_capture_on_commit_callbacks() as callbacks:
        out, _ = load(document)
    assert 'settings.workspace.name: "TruePPM Workspace" -> "Staging"' in out
    assert 'settings.workspace.currency: "USD" -> "EUR"' in out
    assert "settings.retention.policies.TASK_RUN_RETENTION_DAYS: null -> " in out
    assert "--apply" in out
    assert Workspace.load().name == "TruePPM Workspace"
    assert not RetentionPolicy.objects.exists()
    assert not AuditEvent.objects.exists()
    assert callbacks == []


def test_apply_saves_and_audits_as_the_actor(operator: Any, load: Any) -> None:
    Workspace.load()
    out, _ = load(_document(name="Prod", currency="EUR"), "--apply")
    assert "Saved 2 setting(s)." in out
    workspace = Workspace.load()
    assert (workspace.name, workspace.currency) == ("Prod", "EUR")
    row = AuditEvent.objects.get(event_type=AuditEventType.SETTINGS_CHANGED)
    assert row.actor == operator
    assert row.metadata == {
        "fields": ["currency", "name"],
        "fields_basis": "changed",
        "via_command": "load_workspace_config",
    }


def test_round_trip_restores_every_section_and_then_changes_nothing(
    operator: Any, load: Any
) -> None:
    Workspace.load()
    load(
        _document(
            name="Source",
            work_week=[True] * 6 + [False],
            fiscal_year_start_month=4,
            allowed_attachment_types=["application/pdf"],
            methodology="AGILE",
            mcp_enabled=False,
        ),
        "--apply",
    )
    load(
        _retention(
            policies={"HISTORY_RETENTION_DAYS": {"enabled": False, "value": 30}},
            schedule={"frequency": "weekly", "day_of_week": 6, "time_of_day_utc": "04:30:00"},
        ),
        "--apply",
    )
    source = _dump()
    Workspace.objects.all().delete()
    RetentionPolicy.objects.all().delete()
    RetentionSchedule.objects.all().delete()

    load(source, "--apply")
    assert _dump() == source
    audited = AuditEvent.objects.count()
    out, err = load(source, "--apply")
    assert "No differences" in out
    assert err == ""
    assert AuditEvent.objects.count() == audited


@pytest.mark.parametrize(
    ("document", "first_rows"),
    [
        # The stored spelling is "03:30:00".
        (_retention(schedule={"time_of_day_utc": "03:30"}), 0),
        # The server keeps this window enabled whatever is sent.
        (
            _retention(
                policies={"TRUEPPM_SYNC_BATCH_RETENTION_HOURS": {"enabled": False, "value": 5}}
            ),
            1,
        ),
        # The serializer trims the name.
        (_document(name="  Acme  "), 1),
    ],
)
def test_a_value_the_server_rewrites_is_saved_and_audited_only_when_it_moves(
    operator: Any, load: Any, document: dict[str, Any], first_rows: int
) -> None:
    RetentionSchedule.objects.create(singleton_key=1, time_of_day_utc="03:30")
    Workspace.objects.create(name="Before")
    audit = AuditEvent.objects.filter(event_type=AuditEventType.SETTINGS_CHANGED)
    load(document, "--apply")
    assert audit.count() == first_rows

    def written() -> list[Any]:
        return [
            Workspace.history.count(),
            *Workspace.objects.values_list("updated_at", flat=True),
            *RetentionSchedule.objects.values_list("updated_at", flat=True),
            *RetentionPolicy.objects.values_list("updated_at", flat=True),
        ]

    before = written()
    load(document, "--apply")

    assert audit.count() == first_rows
    assert written() == before


def test_the_retention_audit_row_names_only_what_moved(operator: Any, load: Any) -> None:
    RetentionSchedule.objects.create(singleton_key=1, time_of_day_utc="03:30")

    load(_retention(schedule={"time_of_day_utc": "03:30", "on_failure": "stop"}), "--apply")

    row = AuditEvent.objects.get(event_type=AuditEventType.SETTINGS_CHANGED)
    assert row.metadata["fields"] == ["schedule.on_failure"]


def test_a_setting_the_file_leaves_out_is_not_touched(operator: Any, load: Any) -> None:
    RetentionPolicy.objects.create(key="TASK_RUN_RETENTION_DAYS", value=10)
    Workspace.load()
    Workspace.objects.update(name="Keep")
    load(_document(currency="EUR"), "--apply")
    assert Workspace.load().name == "Keep"
    assert RetentionPolicy.objects.get().value == 10


def test_an_override_the_file_does_not_list_is_named_and_kept(operator: Any, load: Any) -> None:
    document = _dump()
    key = "TASK_RUN_RETENTION_DAYS"
    RetentionPolicy.objects.create(key=key, value=3, enabled=True)
    out, err = load(document)
    assert f"settings.retention.policies.{key} is set here and not in the file" in err
    assert "No differences" in out
    load(document, "--apply")
    assert RetentionPolicy.objects.get(key=key).value == 3

    for without_policies in (_document(), _retention(schedule={})):
        assert "not in the file" not in load(without_policies)[1]
    listed = _retention(policies={key: {"enabled": True, "value": 3}})
    assert "not in the file" not in load(listed)[1]


def test_one_bad_value_rolls_back_every_section(operator: Any, load: Any) -> None:
    Workspace.load()
    document = _document(name="Half")
    document["settings"]["retention"] = {
        "policies": {"TASK_RUN_RETENTION_DAYS": {"enabled": True, "value": 0}}
    }
    with pytest.raises(CommandError, match=re.escape("settings.retention was refused")):
        load(document, "--apply")
    assert Workspace.load().name == "TruePPM Workspace"
    assert not AuditEvent.objects.exists()


@pytest.mark.parametrize(
    "values",
    [
        {"timezone": "Mars/Olympus"},
        {"near_critical_threshold_days": 9999},
        {"allowed_attachment_types": ["text/html"]},
        {"fiscal_year_start_month": 2, "fiscal_year_start_day": 31},
        {"calendar": "00000000-0000-4000-8000-000000000000"},
        {"methodology": None},
    ],
)
def test_the_api_validation_applies_in_a_dry_run_too(
    operator: Any, load: Any, values: dict[str, Any]
) -> None:
    with pytest.raises(CommandError, match=re.escape("settings.workspace was refused")):
        load(_document(**values))


@pytest.mark.parametrize(
    ("change", "message"),
    [
        ({"schema_version": 2}, "schema version 2"),
        ({"schema_version": True}, "schema version True"),
        ({"extra": 1}, "does not know: extra"),
        ({"settings": {"workspace": {"subdomain": "x"}}}, "settings.workspace.subdomain"),
        ({"settings": {"workspace": {"confirm_text": "x"}}}, "settings.workspace.confirm_text"),
        ({"settings": {"email": {"host": "x"}}}, "settings.email"),
        ({"settings": {"workspace": None}}, "must be a JSON object"),
        ({"settings": {"retention": {"policies": {"NOPE": {}}}}}, "retention.policies.NOPE"),
        (
            {"settings": {"retention": {"policies": {"TASK_RUN_RETENTION_DAYS": {"x": 1}}}}},
            "TASK_RUN_RETENTION_DAYS.x",
        ),
        ({"read_only": {"environment": {"SECRET_KEY": "x"}}}, "SECRET_KEY"),
        ({"withheld": {"nope": "x"}}, "withheld.nope"),
    ],
)
def test_an_unknown_version_or_key_is_refused(
    operator: Any, load: Any, change: dict[str, Any], message: str
) -> None:
    with pytest.raises(CommandError, match=re.escape(message)):
        load({**_document(), **change}, "--apply")


@pytest.mark.parametrize(
    ("text", "message"),
    [
        ("{", "not valid JSON"),
        ("[]", "must be a JSON object"),
        ("{}", "not a workspace configuration"),
        ('{"format": "x", "format": "y"}', "appears twice"),
    ],
)
def test_a_file_that_is_not_a_configuration_is_refused(
    operator: Any, load: Any, text: str, message: str
) -> None:
    with pytest.raises(CommandError, match=re.escape(message)):
        load(text, "--apply")


class TestActor:
    def test_is_required(self, tmp_path: Path) -> None:
        with pytest.raises(CommandError, match="--actor"):
            call_command("load_workspace_config", str(tmp_path / "x"))

    def test_must_be_an_active_account(self, operator: Any, load: Any) -> None:
        with pytest.raises(CommandError, match="no active user"):
            load(_document(name="x"), actor="nobody")
        User.objects.filter(pk=operator.pk).update(is_active=False)
        with pytest.raises(CommandError, match="no active user"):
            load(_document(name="x"))

    def test_member_is_refused(self, load: Any) -> None:
        User.objects.create_user(username="mia", password="pw")
        with pytest.raises(CommandError, match="workspace Admin"):
            load(_document(name="x"), "--apply", actor="mia")
        assert not Workspace.objects.filter(name="x").exists()

    def test_workspace_admin_may_change_settings_but_not_retention(self, load: Any) -> None:
        user = User.objects.create_user(username="ada", password="pw")
        WorkspaceMembership.objects.create(
            workspace=Workspace.load(), user=user, role=WorkspaceRole.ADMIN
        )
        load(_document(name="Ada's"), "--apply", actor="ada")
        assert Workspace.load().name == "Ada's"
        with pytest.raises(CommandError, match="superuser"):
            load(_retention(schedule={"frequency": "off"}), "--apply", actor="ada")
        assert not RetentionSchedule.objects.filter(frequency="off").exists()


class TestDeploymentOwnedValues:
    @override_settings(TRUEPPM_MCP_ENABLED=False, TRUEPPM_PUBLIC_BOARD_SHARING_ENABLED=False)
    def test_a_file_cannot_lift_the_operators_switches(self, operator: Any, load: Any) -> None:
        Workspace.load()
        document = _document(mcp_enabled=True, public_sharing=True)
        document["read_only"] = {
            "environment": {
                "TRUEPPM_MCP_ENABLED": True,
                "TRUEPPM_PUBLIC_BOARD_SHARING_ENABLED": True,
            }
        }
        _, err = load(document, "--apply")
        assert "TRUEPPM_MCP_ENABLED is set by the deployment and was not applied" in err
        environment = _dump()["read_only"]["environment"]
        assert environment["TRUEPPM_MCP_ENABLED"] is False
        assert environment["TRUEPPM_PUBLIC_BOARD_SHARING_ENABLED"] is False

    def test_email_is_shown_and_never_loaded(self, operator: Any, load: Any) -> None:
        email = WorkspaceEmailSettings.load()
        email.from_name = "Here"
        email.save()
        document = {**_document(), "read_only": {"email": {"from_name": "There", "host": "evil"}}}
        out, err = load(document, "--apply")
        assert "No differences" in out
        assert "Different here: from_name, host" in err
        email.refresh_from_db()
        assert (email.from_name, email.host) == ("Here", "")


class TestSideEffectsMatchTheApi:
    def test_agile_off_over_an_active_sprint_needs_the_workspace_name(
        self, operator: Any, load: Any
    ) -> None:
        workspace = Workspace.load()
        project = Project.objects.create(name="P", start_date=date(2026, 1, 5))
        Sprint.objects.create(
            project=project,
            name="S",
            start_date=date(2026, 1, 5),
            finish_date=date(2026, 1, 16),
            state=SprintState.ACTIVE,
        )
        document = _document(agile_enabled=False)
        with pytest.raises(CommandError, match=r"hides 1 active sprint.*--confirm-workspace"):
            load(document, "--apply")
        with pytest.raises(CommandError, match="--confirm-workspace"):
            load(document, "--apply", "--confirm-workspace", "Wrong name")
        assert Workspace.load().agile_enabled is True
        load(document, "--apply", "--confirm-workspace", workspace.name)
        assert Workspace.load().agile_enabled is False
        row = AuditEvent.objects.get(event_type=AuditEventType.CAPABILITY_CHANGED)
        assert row.actor == operator
        assert row.metadata["key"] == "agile"

    def test_hiding_an_area_that_holds_data_shows_the_counts_first(
        self, operator: Any, load: Any
    ) -> None:
        workspace = Workspace.load()
        Resource.objects.create(name="Ana")
        document = _document(resources_enabled=False)
        with pytest.raises(CommandError, match="hides 1 resources"):
            load(document, "--apply")
        _, err = load(document, "--apply", "--confirm-workspace", workspace.name)
        assert "hides 1 resources" in err
        assert Workspace.load().resources_enabled is False

    def test_a_dry_run_queues_no_webhook_for_an_area_switch(self, operator: Any, load: Any) -> None:
        project = Project.objects.create(name="P", start_date=date(2026, 1, 5))
        ProjectMembership.objects.create(project=project, user=operator, role=Role.ADMIN)
        Webhook.objects.create(
            project=project,
            url="https://hook.test/",
            secret="x",
            created_by=operator,
            events=["capabilities.changed"],
        )
        document = _document(time_cost_enabled=False)
        load(document)
        assert not WebhookDelivery.objects.exists()
        load(document, "--apply")
        assert WebhookDelivery.objects.count() == 1

    def test_a_calendar_change_recomputes_inheriting_projects(
        self, operator: Any, load: Any
    ) -> None:
        from trueppm_api.apps.scheduling.models import ScheduleRequest

        Workspace.load()
        project = Project.objects.create(name="P", start_date=date(2026, 1, 5))
        calendar = Calendar.objects.create(name="Six day", working_days=63)
        load(_document(calendar=str(calendar.pk)), "--apply")
        assert ScheduleRequest.objects.filter(project=project).exists()

    def test_resending_the_stored_methodology_does_not_record_a_choice(
        self, operator: Any, load: Any
    ) -> None:
        workspace = Workspace.load()
        assert workspace.methodology == Methodology.HYBRID
        load(_document(methodology=str(workspace.methodology)), "--apply")
        assert not AuditEvent.objects.exists()

    def test_shortening_a_window_warns_about_the_next_purge(self, operator: Any, load: Any) -> None:
        name = "TASK_RUN_RETENTION_DAYS"
        _, err = load(_retention(policies={name: {"enabled": True, "value": 1}}))
        assert f"{name} gets shorter" in err
        _, err = load(_retention(policies={name: {"enabled": True, "value": 3650}}))
        assert "gets shorter" not in err

    def test_a_value_stored_differently_is_reported(self, operator: Any, load: Any) -> None:
        name = "TRUEPPM_SYNC_BATCH_RETENTION_HOURS"
        _, err = load(_retention(policies={name: {"enabled": False, "value": 48}}), "--apply")
        assert f"settings.retention.policies.{name}.enabled is stored as true, not false" in err


def test_invites_are_not_in_the_file(operator: Any) -> None:
    WorkspaceInvite.objects.create(
        workspace=Workspace.load(),
        email="someone@example.com",
        token_hash="f" * 64,
        expires_at=WorkspaceInvite.default_expiry(),
    )
    assert "someone@example.com" not in render_document(build_document())
