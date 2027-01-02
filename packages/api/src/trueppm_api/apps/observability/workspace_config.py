"""The workspace's settings as a file: what is written, and how it is loaded (ADR-1807).

Backs ``manage.py dump_workspace_config`` and ``load_workspace_config``. It lives in this
app because it reads settings from several others, and this is the only layer that may.

**Exporting is opt-in per field.** :data:`EXPORTED` names every field the file may hold, so
a column added tomorrow, a credential included, is absent until someone adds it. The
serializers still own each value's format and validation; a test compares :data:`EXPORTED`
and :data:`NOT_EXPORTED` with the models and fails when a field is in neither.

**Loading is the API's own write path.** The workspace section goes through
``apply_workspace_settings`` and the retention section through ``apply_retention_update``,
as the actor, with the role each endpoint asks for.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlsplit

from django.conf import settings
from django.db import transaction
from rest_framework import serializers

from trueppm_api.apps.notifications.models import WorkspaceEmailSettings
from trueppm_api.apps.notifications.serializers import WorkspaceEmailSettingsSerializer
from trueppm_api.apps.observability.models import RetentionPolicy, RetentionSchedule
from trueppm_api.apps.observability.retention import RETENTION_KEYS, RETENTION_SPECS
from trueppm_api.apps.observability.serializers import (
    RetentionScheduleSerializer,
    RetentionUpdateSerializer,
)
from trueppm_api.apps.observability.services import apply_retention_update
from trueppm_api.apps.projects.mcp_settings import _instance_enabled as mcp_instance_enabled
from trueppm_api.apps.projects.sharing_settings import public_sharing_instance_enabled
from trueppm_api.apps.workspace.capabilities import CAPABILITY_FIELDS, sign_counts_as_of
from trueppm_api.apps.workspace.models import AuditEventType, Workspace
from trueppm_api.apps.workspace.permissions import is_workspace_admin
from trueppm_api.apps.workspace.serializers import WorkspaceSettingsSerializer
from trueppm_api.apps.workspace.services import FIELDS_BASIS_CHANGED, record_audit_event
from trueppm_api.apps.workspace.settings_write import (
    SwitchOffUnconfirmed,
    apply_workspace_settings,
    lock_workspace_settings,
    plan_switch_changes,
)

FORMAT = "trueppm-workspace-config"
#: Raised when a key is removed, renamed or changes meaning. A new optional key does not
#: raise it: an older release refuses the unknown key by name, which is the right answer.
SCHEMA_VERSION = 1

#: Every field the file may hold, per section. This is an allow list: see the module note.
EXPORTED: dict[str, tuple[str, ...]] = {
    "workspace": (
        "name",
        "timezone",
        "fiscal_year_start_month",
        "fiscal_year_start_day",
        "work_week",
        "default_project_view",
        "allow_guests",
        "public_sharing",
        "public_sharing_override_policy",
        "iteration_label",
        "iteration_label_override_policy",
        "mc_history_enabled",
        "mc_history_retention_cap",
        "mc_history_attribution_audience",
        "mc_history_override_policy",
        "methodology",
        "methodology_override_policy",
        "task_duration_change_percent_policy",
        "task_duration_change_percent_override_policy",
        "estimation_scale",
        "near_critical_threshold_days",
        "sprint_picker_ready_only_default",
        "attachments_enabled",
        "allowed_attachment_types",
        "attachments_override_policy",
        "mcp_enabled",
        "agile_enabled",
        "resources_enabled",
        "time_cost_enabled",
        "feedback_enabled",
        "feedback_url",
        "currency",
        "calendar",
        "calendar_override_policy",
    ),
    "retention_policy": ("enabled", "value"),
    "retention_schedule": ("frequency", "time_of_day_utc", "day_of_week", "on_failure"),
    "email": (
        "transport_mode",
        "host",
        "port",
        "security",
        "password_is_set",
        "from_name",
        "from_email",
        "reply_to",
        "dkim_selector",
        "max_recipients",
        "throttle_per_min",
    ),
}

#: Fields of the same models and serializers that are left out on purpose, and why.
NOT_EXPORTED: dict[str, dict[str, str]] = {
    "workspace": {
        "id": "row identity",
        "singleton_key": "row identity",
        "subdomain": "no API writes it, and a self-hosted install has none",
        "logo": "an uploaded file, not a setting",
        "logo_mime": "describes the uploaded file",
        "logo_url": "derived from the uploaded file",
        "fiscal_year_start_display": "derived from the month and day",
        "guest_count": "a count of members",
        "capabilities": "derived from the area switches, and names who changed them",
        "capability_reason": "input to one save, never stored",
        "confirm_text": "typed by a person at the time of the change, never read from a file",
        "counts_as_of": "proof of one confirmation, never stored",
        "notified": "who one save told, never stored",
        "agent_refusals_since_off": "a count of refused requests",
        "onboarding_state": "progress of this install's first run",
        "onboarding_stage": "progress of this install's first run",
        "onboarding_completed_at": "progress of this install's first run",
        "created_at": "when this row was written",
        "updated_at": "when this row was written",
    },
    "retention_policy": {
        "id": "row identity",
        "key": "the key the policy is listed under",
        "updated_at": "when this row was written",
    },
    "retention_schedule": {
        "id": "row identity",
        "singleton_key": "row identity",
        "updated_at": "when this row was written",
    },
    "email": {
        "id": "row identity",
        "singleton_key": "row identity",
        "password": "a credential",
        "password_ciphertext": "a credential",
        "username": "half of a credential; for some providers it is an access key id",
        "bounce_webhook_url": "nothing reads it, and a webhook URL can carry a token",
        "updated_at": "when this row was written",
        "updated_by": "names a person",
    },
}

#: Tables that hold install-wide configuration or hang off the workspace and are not in the
#: file at all. Keyed by model label so a test can find a new one that nobody decided on.
NOT_EXPORTED_TABLES: dict[str, str] = {
    "workspace.HistoricalWorkspace": "history of the settings, not the settings",
    "workspace.WorkspaceMembership": "people and their roles",
    "workspace.WorkspaceInvite": "people, and one-time tokens",
    "workspace.WorkspaceInviteLink": "a one-time token",
    "workspace.Group": "people and the access they get",
    "sso.SsoProviderPolicy": "each install registers its own client with its provider",
    "observability.BeatHeartbeat": "a runtime signal",
}

#: Why ``read_only.email`` is shown and never loaded. Saving it opens a connection to the
#: named server with the stored password, and a file from another install must not be able to
#: send this install's password to that install's server.
EMAIL_NOTE = "email is never loaded from a file; change it in Settings > Email"


class ConfigDocumentError(Exception):
    """The file cannot be used, or the actor may not apply it. Nothing was written."""


class _RollBack(Exception):
    """Undoes the savepoint: ends a dry run, or an apply that changed no setting."""


@dataclass
class LoadResult:
    """What a load changed, or would change."""

    #: ``(dotted setting, before, after)``, ordered by setting.
    changes: list[tuple[str, Any, Any]] = field(default_factory=list)
    #: Things the operator should know that are not changes.
    notes: list[str] = field(default_factory=list)


# ---------------------------------------------------------------------------
# Dump
# ---------------------------------------------------------------------------


def build_document() -> dict[str, Any]:
    """The workspace configuration as plain JSON values. Writes nothing."""
    withheld: dict[str, str] = {}
    workspace = _read(
        "workspace",
        WorkspaceSettingsSerializer(Workspace.objects.first() or Workspace()),
        withheld,
        prefix="settings.workspace.",
    )
    email = _read(
        "email",
        WorkspaceEmailSettingsSerializer(
            WorkspaceEmailSettings.objects.first() or WorkspaceEmailSettings()
        ),
        withheld,
        prefix="read_only.email.",
    )
    schedule = _read(
        "retention_schedule",
        RetentionScheduleSerializer(RetentionSchedule.objects.first() or RetentionSchedule()),
        withheld,
        prefix="settings.retention.schedule.",
    )
    return {
        "format": FORMAT,
        "schema_version": SCHEMA_VERSION,
        "product_version": settings.TRUEPPM_VERSION,
        "settings": {
            "workspace": workspace,
            "retention": {
                # Overrides only. A window with no override follows the deployment's own
                # default, which is under read_only.environment; writing it here would turn
                # that default into an override on the next load.
                "policies": {
                    row.key: {name: getattr(row, name) for name in EXPORTED["retention_policy"]}
                    for row in RetentionPolicy.objects.filter(key__in=RETENTION_KEYS)
                },
                "schedule": schedule,
            },
        },
        "read_only": {"environment": _environment(), "email": email},
        "withheld": withheld,
    }


def render_document(document: dict[str, Any]) -> str:
    """``document`` as text that is byte-identical for identical settings."""
    return json.dumps(document, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def _environment() -> dict[str, Any]:
    """Values the deployment owns, under the names an operator sets them by."""
    return {
        "TRUEPPM_MCP_ENABLED": mcp_instance_enabled(),
        "TRUEPPM_PUBLIC_BOARD_SHARING_ENABLED": public_sharing_instance_enabled(),
        **{
            spec["key"]: getattr(settings, spec["key"], spec["default"]) for spec in RETENTION_SPECS
        },
    }


def _read(
    section: str, serializer: serializers.Serializer[Any], withheld: dict[str, str], *, prefix: str
) -> dict[str, Any]:
    """The exported fields of one row, each rendered by its own serializer field.

    Field by field rather than ``serializer.data``, which would also run the computed
    fields the file leaves out.
    """
    out: dict[str, Any] = {}
    for name in EXPORTED[section]:
        bound = serializer.fields[name]
        raw = bound.get_attribute(serializer.instance)
        # A relation's attribute is a stand-in object whose pk is None when unset.
        empty = raw is None or (
            isinstance(bound, serializers.PrimaryKeyRelatedField) and raw.pk is None
        )
        value = None if empty else _plain(bound.to_representation(raw))
        reason = _withhold_reason(name, value)
        if reason is not None:
            withheld[prefix + name] = reason
            continue
        out[name] = value
    return out


def _plain(value: Any) -> Any:
    """Reduce a serializer's output to what JSON holds, so a dump compares equal to a parse."""
    return json.loads(json.dumps(value, default=str))


def _withhold_reason(name: str, value: Any) -> str | None:
    """Why this value may not go in a file, or ``None`` when it may.

    A link can carry a credential as user info, or as a token in its query or fragment, and
    a token cannot be told from an ordinary parameter. All of them are held back.
    """
    if not isinstance(value, str) or not value:
        return None
    if name == "feedback_url":
        try:
            parts = urlsplit(value)
        except ValueError:
            return "not a readable URL"
        if "@" in parts.netloc or parts.query or parts.fragment:
            return "the URL has user info, a query or a fragment, which can carry a credential"
    if name == "host" and ("@" in value or "/" in value):
        return "not a plain host name, so it can carry a credential"
    return None


# ---------------------------------------------------------------------------
# Load
# ---------------------------------------------------------------------------


def parse_document(text: str) -> dict[str, Any]:
    """Parse and check the shape of a file. Values are checked later, by the serializers.

    Raises:
        ConfigDocumentError: not JSON, another format or schema version, or a key this
            release does not know. An unknown key is refused, not skipped: skipping would
            report success for a setting that was never applied.
    """
    try:
        document = json.loads(text, object_pairs_hook=_no_duplicate_keys)
    except (ValueError, RecursionError) as exc:
        raise ConfigDocumentError(f"The file is not valid JSON: {exc}") from exc
    root = _mapping(document, "the file")
    if root.get("format") != FORMAT:
        raise ConfigDocumentError(f'The file is not a workspace configuration ("{FORMAT}").')
    version = root.get("schema_version")
    if type(version) is not int or version != SCHEMA_VERSION:
        raise ConfigDocumentError(
            f"The file has schema version {version!r}; this release reads {SCHEMA_VERSION}."
        )
    allowed = ("format", "schema_version", "product_version", "settings", "read_only", "withheld")
    _known(root, allowed, "")
    wanted = _section(root, "settings", ("workspace", "retention"), "")
    _section(wanted, "workspace", EXPORTED["workspace"], "settings.")
    retention = _section(wanted, "retention", ("policies", "schedule"), "settings.")
    _section(retention, "schedule", EXPORTED["retention_schedule"], "settings.retention.")
    policies = _section(retention, "policies", RETENTION_KEYS, "settings.retention.")
    for key in policies:
        _section(policies, key, EXPORTED["retention_policy"], "settings.retention.policies.")
    read_only = _section(root, "read_only", ("environment", "email"), "")
    _section(read_only, "environment", _environment(), "read_only.")
    _section(read_only, "email", EXPORTED["email"], "read_only.")
    _section(
        root,
        "withheld",
        [
            *(f"settings.workspace.{name}" for name in EXPORTED["workspace"]),
            *(f"read_only.email.{name}" for name in EXPORTED["email"]),
        ],
        "",
    )
    return root


def load_document(
    document: dict[str, Any], *, actor: Any, apply: bool, confirm_workspace: str = ""
) -> LoadResult:
    """Apply a parsed ``document`` as ``actor``, or find out what applying it would do.

    A dry run makes the same writes inside a transaction and rolls it back, so it reports
    exactly what a real run does and fails where a real run fails. Callbacks registered for
    commit (recomputes, broadcasts, webhooks) are discarded with it.

    Only settings whose value differs are sent, so a load never records a choice nobody
    made by re-sending the stored value. A file may also spell the stored value another
    way, or ask for one the server overrides, and that is only known after saving. So a
    load that leaves every setting as it was is rolled back, and loading a file twice
    writes nothing the second time.

    Raises:
        ConfigDocumentError: a value is invalid, the actor lacks the role, or turning an
            area off needs ``confirm_workspace``. Nothing was written.
    """
    result = LoadResult(notes=_notes(document))
    wanted = document.get("settings") or {}
    try:
        with transaction.atomic():
            workspace = lock_workspace_settings()
            before = build_document()
            stored = before["settings"]
            result.notes += _apply_workspace(
                workspace,
                _differing(wanted.get("workspace") or {}, stored["workspace"]),
                actor=actor,
                confirm=confirm_workspace,
            )
            _apply_retention(wanted.get("retention") or {}, stored["retention"], actor=actor)
            after = build_document()
            result.changes = list(_diff(before, after))
            result.notes += _retention_warnings(result.changes, after["read_only"]["environment"])
            result.notes += _altered(wanted, after["settings"], "settings.")
            if not apply or _same(before["settings"], after["settings"]):
                raise _RollBack
    except _RollBack:
        pass
    return result


def _apply_workspace(
    workspace: Workspace, data: dict[str, Any], *, actor: Any, confirm: str
) -> list[str]:
    """Save the workspace section. Returns what the operator should know about it."""
    if not data:
        return []
    if not is_workspace_admin(actor):
        raise ConfigDocumentError("--actor must be a workspace Admin to change workspace settings.")
    _refuse_credentials(data)
    extra = {"confirm_text": confirm, "capability_reason": "Loaded from a configuration file"}
    if confirm == workspace.name:
        # The command's form of sending the counts back. They are printed either way: in the
        # refusal below, or as a note when the name came with the first run.
        extra["counts_as_of"] = sign_counts_as_of(list(CAPABILITY_FIELDS))
    serializer = WorkspaceSettingsSerializer(workspace, data={**data, **extra}, partial=True)
    _validate(serializer, "settings.workspace")
    # Again, on what will be saved: the serializer trims characters such as a no-break
    # space that hide a URL's user info from the check on the raw text.
    _refuse_credentials({k: v for k, v in serializer.validated_data.items() if k in data})
    try:
        switches = plan_switch_changes(workspace, serializer.validated_data)
    except SwitchOffUnconfirmed as exc:
        raise ConfigDocumentError(
            "The file turns off an area that holds data, which hides "
            f"{_hidden(exc.active, exc.counts)}. To "
            "confirm, pass --confirm-workspace with the workspace's exact current name."
        ) from exc
    apply_workspace_settings(
        serializer,
        switches=switches,
        actor=actor,
        audit_metadata={"via_command": "load_workspace_config"},
    )
    hidden = _hidden(switches.active_sprints, switches.counts)
    return [f"Turning areas off hides {hidden}."] if hidden else []


def _refuse_credentials(values: dict[str, Any]) -> None:
    """Refuse a value that can carry a credential, naming the setting and not the value."""
    for name, value in values.items():
        reason = _withhold_reason(name, value)
        if reason is not None:
            raise ConfigDocumentError(
                f"settings.workspace.{name}: {reason}. Set it in the app instead."
            )


def _hidden(active_sprints: int, counts: dict[str, dict[str, int]]) -> str:
    """What turning areas off takes out of view, in words."""
    parts = [f"{active_sprints} active sprint(s)"] if active_sprints else []
    parts += [
        f"{count} {name.replace('_', ' ')}"
        for area in counts.values()
        for name, count in area.items()
        if count
    ]
    return ", ".join(parts)


def _apply_retention(wanted: dict[str, Any], stored: dict[str, Any], *, actor: Any) -> None:
    policies = {
        key: policy
        for key, policy in (wanted.get("policies") or {}).items()
        if not _same(policy, stored["policies"].get(key))
    }
    schedule = _differing(wanted.get("schedule") or {}, stored["schedule"])
    if not policies and not schedule:
        return
    # The endpoint's rule (IsWorkspaceOperator): a window decides what the purge deletes.
    if not actor.is_superuser:
        raise ConfigDocumentError("--actor must be a superuser to change retention settings.")
    data: dict[str, Any] = {
        "policies": [{**policy, "key": key} for key, policy in sorted(policies.items())]
    }
    if schedule:
        # Whole, because the weekly-needs-a-day rule reads both fields.
        data["schedule"] = {**stored["schedule"], **schedule}
    serializer = RetentionUpdateSerializer(data=data)
    _validate(serializer, "settings.retention")
    apply_retention_update(serializer.validated_data)
    # What was sent is not what moved: compare what is stored now.
    now = build_document()["settings"]["retention"]
    moved = [
        *(k for k in policies if not _same(stored["policies"].get(k), now["policies"].get(k))),
        *(f"schedule.{name}" for name in _differing(now["schedule"], stored["schedule"])),
    ]
    if not moved:
        return
    record_audit_event(
        event_type=AuditEventType.SETTINGS_CHANGED,
        actor=actor,
        target_type="workspace",
        target_label="Retention settings",
        metadata={
            "fields": sorted(moved),
            "fields_basis": FIELDS_BASIS_CHANGED,
            "via_command": "load_workspace_config",
        },
    )


def _validate(serializer: serializers.BaseSerializer[Any], where: str) -> None:
    if not serializer.is_valid():
        detail = json.dumps(serializer.errors, default=str, sort_keys=True)
        raise ConfigDocumentError(f"{where} was refused: {detail}")


def _differing(wanted: dict[str, Any], stored: dict[str, Any]) -> dict[str, Any]:
    """The wanted values that are not already stored. A withheld one counts as different."""
    return {k: v for k, v in wanted.items() if k not in stored or not _same(stored[k], v)}


def _same(a: Any, b: Any) -> bool:
    """JSON equality. Python's own says ``True == 1``."""
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


def _notes(document: dict[str, Any]) -> list[str]:
    """Differences in the parts a load never applies, and a different release."""
    notes = []
    version = document.get("product_version")
    if version != settings.TRUEPPM_VERSION:
        notes.append(f"The file was written by {version}; this is {settings.TRUEPPM_VERSION}.")
    here = build_document()["read_only"]
    given = document.get("read_only") or {}
    for name, value in sorted((given.get("environment") or {}).items()):
        if not _same(value, here["environment"][name]):
            notes.append(
                f"{name} is set by the deployment and was not applied: "
                f"file {_show(value)}, here {_show(here['environment'][name])}."
            )
    differs = sorted(_differing(given.get("email") or {}, here["email"]))
    if differs:
        notes.append(f"{EMAIL_NOTE}. Different here: {', '.join(differs)}.")
    for name, reason in sorted((document.get("withheld") or {}).items()):
        notes.append(f"{name} was left out of the file ({reason}), so it was not compared.")
    retention = (document.get("settings") or {}).get("retention") or {}
    if "policies" in retention:
        # The file lists overrides only, so one missing from it is a difference the
        # comparison of the file's own keys cannot find.
        stored = RetentionPolicy.objects.filter(key__in=RETENTION_KEYS)
        for key in sorted(set(stored.values_list("key", flat=True)) - set(retention["policies"])):
            notes.append(
                f"settings.retention.policies.{key} is set here and not in the file. "
                "It stays as it is."
            )
    return notes


def _retention_warnings(
    changes: Iterable[tuple[str, Any, Any]], defaults: dict[str, Any]
) -> list[str]:
    """Name each window the change shortens: the next purge deletes what falls outside it."""
    prefix = "settings.retention.policies."
    out = []
    for name, old, new in changes:
        if not name.startswith(prefix) or not isinstance(new, dict) or not new["enabled"]:
            continue
        key = name.removeprefix(prefix)
        window = defaults[key] if old is None else (old["value"] if old["enabled"] else None)
        if window is None or new["value"] < window:
            out.append(f"{key} gets shorter: the next purge deletes rows older than the new limit.")
    return out


def _altered(wanted: dict[str, Any], stored: dict[str, Any], prefix: str) -> Iterator[str]:
    """Values the server stored differently from how the file wrote them."""
    for key, value in sorted(wanted.items()):
        if isinstance(value, dict):
            yield from _altered(value, stored.get(key) or {}, f"{prefix}{key}.")
        elif key not in stored or not _same(stored[key], value):
            yield f"{prefix}{key} is stored as {_show(stored.get(key))}, not {_show(value)}."


def _diff(before: dict[str, Any], after: dict[str, Any]) -> Iterator[tuple[str, Any, Any]]:
    for section, old, new in (
        ("workspace", before["settings"]["workspace"], after["settings"]["workspace"]),
        (
            "retention.policies",
            before["settings"]["retention"]["policies"],
            after["settings"]["retention"]["policies"],
        ),
        (
            "retention.schedule",
            before["settings"]["retention"]["schedule"],
            after["settings"]["retention"]["schedule"],
        ),
    ):
        for name in sorted({*old, *new}):
            if not _same(old.get(name), new.get(name)):
                yield f"settings.{section}.{name}", old.get(name), new.get(name)


def _show(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def render_change(change: tuple[str, Any, Any]) -> str:
    """One line per changed setting, in the style of a diff."""
    name, old, new = change
    return f"{name}: {_show(old)} -> {_show(new)}"


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    """Refuse a repeated key. JSON keeps the last one silently, which hides a bad merge."""
    out: dict[str, Any] = {}
    for key, value in pairs:
        if key in out:
            raise ValueError(f"the key {key!r} appears twice")
        out[key] = value
    return out


def _mapping(value: Any, where: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ConfigDocumentError(f"{where} must be a JSON object.")
    return value


def _section(parent: dict[str, Any], key: str, allowed: Iterable[str], path: str) -> dict[str, Any]:
    """The object at ``key``, or an empty one when the file leaves it out."""
    if key not in parent:
        return {}
    value = _mapping(parent[key], path + key)
    _known(value, allowed, f"{path}{key}.")
    return value


def _known(value: dict[str, Any], allowed: Iterable[str], path: str) -> None:
    unknown = sorted(set(value) - set(allowed))
    if unknown:
        raise ConfigDocumentError(
            "This release does not know: " + ", ".join(path + key for key in unknown) + "."
        )
