"""Freeze the shape of the public contract surfaces nothing else pins (#4387).

``FROZEN_WS_EVENT_TYPES`` freezes broadcast event names and the webhook catalog is
capped, but three other surfaces a client or the Enterprise repo builds against had
no guard, so a rename stayed green in OSS CI and broke the far side silently:

* **Extension signals.** An Enterprise receiver takes the kwargs a
  ``dispatch_extension_signal()`` call site sends. Rename one and the receiver raises
  ``TypeError``, ``dispatch_extension_signal()`` logs and swallows it, and the
  Enterprise feature goes dead with both repos green. The kwargs are read from the
  call sites by AST, so the manifest tracks what is really sent, not what a
  docstring says.
* **``register_*`` seams.** Enterprise calls these by name and position at startup.
* **Consumer-originated WebSocket frames.** ``resync_required`` and the
  ``replayed`` envelope key are sent by ``sync/consumers.py`` itself, never through
  ``broadcast_board_event()``, so the broadcast freeze scan never sees them.
* **Provider registries.** Enterprise imports each registry object by name and calls
  ``register()`` on it. The catalog test checks the names only against the docs page,
  so a rename that edits both stays green there.

Each manifest is a literal. A deliberate change is made by editing the literal in
the same diff, which is the point: the change becomes visible to a reviewer and to
the Enterprise repo, instead of being silent. Every manifest has a negative control
that feeds the scanner a renamed copy of real source and asserts the drift is seen.

The MCP tool surface has the same guard in ``packages/mcp/tests/test_tool_surface_freeze.py``.
The list of surfaces lives in ``.claude/skills/architect/SKILL.md`` (Public contract
surfaces) so the next new surface gets a guard when it is created.
"""

from __future__ import annotations

import ast
from pathlib import Path

import pytest

SRC = Path(__file__).resolve().parent.parent / "src" / "trueppm_api"
CONSUMERS = SRC / "apps" / "sync" / "consumers.py"

#: Marker for a call site that splats a ``**mapping`` the scanner cannot resolve to a
#: dict literal in the same module.
SPLAT = "**"

#: ``signal name -> kwargs its dispatch sites send`` (``sender`` excluded; it is the
#: fixed convention in ``core/extension_signals.py``). An empty set means the signal
#: is declared but nothing in OSS dispatches it yet; its name is still frozen.
FROZEN_EXTENSION_SIGNALS: dict[str, frozenset[str]] = {
    "agent_action_prune_requested": frozenset({"actor", "cutoff_at", "cutoff_sequence"}),
    "agent_action_recorded": frozenset({"action", "action_id"}),
    "audit_event_created": frozenset({"audit_event", "audit_event_id"}),
    "celery_task_failed": frozenset({"exception", "task_id", "task_name", "traceback_str"}),
    "celery_task_permanently_failed": frozenset(
        {"exception", "project_id", "task_id", "task_name", "traceback_str"}
    ),
    "celery_task_retried": frozenset({"attempt", "exception", "task_id", "task_name"}),
    "celery_task_started": frozenset({"args", "kwargs", "task_id", "task_name"}),
    "celery_task_succeeded": frozenset({"runtime_seconds", "task_id", "task_name"}),
    "forecast_recompute_requested": frozenset(
        {"plan_version", "plan_version_current", "project_id", "run_id", "staleness"}
    ),
    "history_record_created": frozenset({"history_instance", "history_type", "instance"}),
    "milestone_forecast_recomputed": frozenset(
        {
            "confidence",
            "cpm_finish",
            "milestone_id",
            "p50",
            "p80",
            "project_id",
            "unmodeled_dependency",
        }
    ),
    "risk_changed": frozenset({"action", "risk"}),
    "sprint_scope_changed": frozenset({"scope_change", "task"}),
    "task_status_changed": frozenset({"new_status", "old_status", "task"}),
    "team_signal_ceiling_proposal_changed": frozenset(
        {"project_id", "proposal_id", "signal_key", "status"}
    ),
    "team_signal_consent_changed": frozenset({"change", "new", "old", "project_id", "signal_key"}),
    "timesheet_review_changed": frozenset(
        {"actor_id", "from_status", "submission_id", "to_status", "user_id", "week_start"}
    ),
    "webhook_auto_deactivated": frozenset(
        {"deactivated_at", "failure_count", "program_id", "project_id", "reason", "webhook_id"}
    ),
}

#: ``module:register_name -> parameter names, in order``. Enterprise calls these at
#: startup; a renamed parameter breaks a keyword call, a reordered one a positional one.
FROZEN_REGISTER_SEAMS: dict[str, tuple[str, ...]] = {
    "apps.observability.otel.provider:register_provider_hook": ("hook",),
    "apps.profiles.services:register_portfolio_access_provider": ("access", "path"),
    "apps.projects.attachment_policy:register_attachment_policy_enforcement_provider": (
        "provider",
    ),
    "apps.projects.calendar_settings:register_calendar_enforcement_provider": ("provider",),
    "apps.projects.iteration_label:register_terminology_enforcement_provider": ("provider",),
    "apps.projects.methodology:register_methodology_enforcement_provider": ("provider",),
    "apps.projects.schema_migrations:register_migration": (
        "surface",
        "from_version",
        "fn",
    ),
    "apps.projects.schema_migrations:register_surface": ("surface", "current_version"),
    "apps.projects.sharing_settings:register_sharing_enforcement_provider": ("provider",),
    "apps.projects.signal_privacy_services:register_default_posture_provider": ("provider",),
    "apps.projects.task_duration_settings:register_duration_policy_enforcement_provider": (
        "provider",
    ),
    "apps.scheduling.calendars:register_calendar_layer_resolver": ("resolver",),
    "apps.scheduling.forecast_history_settings:register_forecast_history_enforcement_provider": (
        "provider",
    ),
    "apps.sso.extensions:register_local_login_policy_provider": ("provider",),
    "apps.sso.extensions:register_oidc_identity_mapper": ("provider",),
    "apps.sync.sequence:register_sequence_receivers": (),
}

#: ``event_type`` values ``sync/consumers.py`` sends directly (not via broadcast).
FROZEN_CONSUMER_FRAME_TYPES: frozenset[str] = frozenset({"resync_required"})

#: Every envelope key a consumer-originated frame carries, ``replayed`` included.
FROZEN_CONSUMER_ENVELOPE_KEYS: frozenset[str] = frozenset(
    {"event_type", "payload", "protocol_version", "replayed", "seq"}
)


#: ``module:NAME -> registry class`` for every module-level provider registry.
FROZEN_PROVIDER_REGISTRIES: dict[str, str] = {
    "apps.integrations.external_sources:EXTERNAL_TASK_SOURCES": "ProviderRegistry",
    "apps.integrations.registry:NOTIFICATION_CHANNELS": "ProviderRegistry",
    "apps.integrations.registry:OUTGOING_CHANNEL_PROVIDERS": "ProviderRegistry",
    "apps.integrations.registry:TASK_LINK_PROVIDERS": "ProviderRegistry",
    "workflows.registry:WORKFLOWS": "WorkflowRegistry",
}

#: ``module:Class.register -> parameter names`` (``self`` included).
FROZEN_REGISTRY_REGISTER_METHODS: dict[str, tuple[str, ...]] = {
    "apps.integrations.registry:ProviderRegistry.register": ("self", "key", "handler"),
    "workflows.registry:WorkflowRegistry.register": ("self", "definition"),
}

_REGISTRY_CLASSES = frozenset(cls for cls in FROZEN_PROVIDER_REGISTRIES.values())


# ---------------------------------------------------------------------------
# Scanners. Each takes source text so a negative control can feed it a mutation.
# ---------------------------------------------------------------------------


def _callee_name(node: ast.expr) -> str | None:
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        return node.attr
    return None


def declared_signals(source: str) -> set[str]:
    """Module-level names bound to ``Signal()`` / ``django.dispatch.Signal()``."""
    names: set[str] = set()
    for node in ast.parse(source).body:
        if not (isinstance(node, ast.Assign) and isinstance(node.value, ast.Call)):
            continue
        if _callee_name(node.value.func) != "Signal":
            continue
        names.update(t.id for t in node.targets if isinstance(t, ast.Name))
    return names


def _dict_literal_keys(tree: ast.Module) -> dict[str, set[str]]:
    """``name -> constant keys`` for every ``name = {...}`` in the module."""
    out: dict[str, set[str]] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and isinstance(node.value, ast.Dict):
            keys = {
                k.value
                for k in node.value.keys
                if isinstance(k, ast.Constant) and isinstance(k.value, str)
            }
            for t in node.targets:
                if isinstance(t, ast.Name):
                    out.setdefault(t.id, set()).update(keys)
    return out


def dispatched_kwargs(source: str, signals: set[str]) -> dict[str, set[str]]:
    """``signal -> kwargs`` from ``dispatch_extension_signal(sig, ...)`` and ``sig.send(...)``.

    A ``**payload`` splat is resolved to the keys of a ``payload = {...}`` literal in
    the same module; anything else is recorded as ``SPLAT`` and fails the freeze.
    """
    found: dict[str, set[str]] = {}
    tree = ast.parse(source)
    literals = _dict_literal_keys(tree)
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        signal: str | None = None
        if _callee_name(func) == "dispatch_extension_signal" and node.args:
            signal = _callee_name(node.args[0])
        elif (
            isinstance(func, ast.Attribute)
            and func.attr in {"send", "send_robust"}
            and _callee_name(func.value) in signals
        ):
            signal = _callee_name(func.value)
        if signal not in signals:
            continue
        keys = found.setdefault(signal, set())
        for kw in node.keywords:
            if kw.arg is None:
                name = kw.value.id if isinstance(kw.value, ast.Name) else None
                keys.update(literals.get(name, {SPLAT}) if name else {SPLAT})
            elif kw.arg != "sender":
                keys.add(kw.arg)
    return found


def _param_names(node: ast.FunctionDef) -> tuple[str, ...]:
    a = node.args
    params = [p.arg for p in (*a.posonlyargs, *a.args, *a.kwonlyargs)]
    if a.vararg:
        params.append("*" + a.vararg.arg)
    if a.kwarg:
        params.append("**" + a.kwarg.arg)
    return tuple(params)


def provider_registries(source: str, module: str) -> dict[str, str]:
    """Module-level ``NAME = <Registry class>(...)`` assignments."""
    out: dict[str, str] = {}
    for node in ast.parse(source).body:
        if not (isinstance(node, ast.Assign) and isinstance(node.value, ast.Call)):
            continue
        cls = _callee_name(node.value.func)
        if cls not in _REGISTRY_CLASSES:
            continue
        out.update({f"{module}:{t.id}": cls for t in node.targets if isinstance(t, ast.Name)})
    return out


def registry_register_methods(source: str, module: str) -> dict[str, tuple[str, ...]]:
    """``register()`` parameters of each registry class defined in the module."""
    return {
        f"{module}:{node.name}.register": _param_names(item)
        for node in ast.parse(source).body
        if isinstance(node, ast.ClassDef) and node.name in _REGISTRY_CLASSES
        for item in node.body
        if isinstance(item, ast.FunctionDef) and item.name == "register"
    }


def register_seams(source: str, module: str) -> dict[str, tuple[str, ...]]:
    """Module-level public ``def register_*`` and their parameter names, in order."""
    seams: dict[str, tuple[str, ...]] = {}
    for node in ast.parse(source).body:
        if isinstance(node, ast.FunctionDef) and node.name.startswith("register_"):
            seams[f"{module}:{node.name}"] = _param_names(node)
    return seams


def consumer_frames(source: str) -> tuple[set[str], set[str]]:
    """``(event_type literals, envelope keys)`` of dict literals passed to ``send_json``.

    Anything the scan cannot read (a non-literal frame, a ``**`` splat, a computed
    key, an ``event_type`` named by a variable or constant) is recorded as ``SPLAT``,
    so it fails the freeze instead of passing unseen. ``event.get(...)`` and
    ``row[...]`` relay a broadcast type, which ``FROZEN_WS_EVENT_TYPES`` owns.
    """
    types: set[str] = set()
    keys: set[str] = set()
    for node in ast.walk(ast.parse(source)):
        if not (isinstance(node, ast.Call) and _callee_name(node.func) == "send_json"):
            continue
        if not (node.args and isinstance(node.args[0], ast.Dict)):
            types.add(SPLAT)
            keys.add(SPLAT)
            continue
        for k, v in zip(node.args[0].keys, node.args[0].values, strict=True):
            if not (isinstance(k, ast.Constant) and isinstance(k.value, str)):
                keys.add(SPLAT)
                continue
            keys.add(k.value)
            if k.value == "event_type" and isinstance(v, ast.Constant):
                types.add(v.value)
            elif k.value == "event_type" and isinstance(v, ast.Name | ast.Attribute):
                types.add(SPLAT)
    return types, keys


# ---------------------------------------------------------------------------
# Tree walks
# ---------------------------------------------------------------------------


def _sources() -> dict[Path, str]:
    return {p: p.read_text() for p in sorted(SRC.rglob("*.py")) if "migrations" not in p.parts}


def _module(path: Path) -> str:
    return ".".join(path.relative_to(SRC).with_suffix("").parts)


def _tree_signal_manifest() -> dict[str, frozenset[str]]:
    sources = _sources()
    signals: set[str] = set()
    for text in sources.values():
        signals |= declared_signals(text)
    kwargs: dict[str, set[str]] = {s: set() for s in signals}
    for text in sources.values():
        for sig, keys in dispatched_kwargs(text, signals).items():
            kwargs[sig] |= keys
    return {s: frozenset(k) for s, k in kwargs.items()}


def _tree_register_manifest() -> dict[str, tuple[str, ...]]:
    seams: dict[str, tuple[str, ...]] = {}
    for path, text in _sources().items():
        seams.update(register_seams(text, _module(path)))
    return seams


def _diff(frozen: dict[str, object], live: dict[str, object]) -> list[str]:
    out = [f"removed or renamed: {k} (was {frozen[k]!r})" for k in sorted(frozen.keys() - live)]
    out += [f"added: {k} = {live[k]!r}" for k in sorted(live.keys() - frozen)]
    out += [
        f"changed: {k}: frozen {frozen[k]!r}, live {live[k]!r}"
        for k in sorted(frozen.keys() & live)
        if frozen[k] != live[k]
    ]
    return out


_HOW = (
    "\nThis is a public contract the Enterprise repo or an external client builds "
    "against. If the change is deliberate, update the manifest in "
    "tests/test_public_contract_surfaces.py in this diff and say so in the changelog."
)


# ---------------------------------------------------------------------------
# Freeze tests
# ---------------------------------------------------------------------------


def test_extension_signal_names_and_kwargs_are_frozen() -> None:
    live = _tree_signal_manifest()
    assert not any(SPLAT in v for v in live.values()), (
        "a dispatch site splats **kwargs, so its payload cannot be frozen; pass keywords"
    )
    drift = _diff(dict(FROZEN_EXTENSION_SIGNALS), dict(live))
    assert not drift, "\n".join(drift) + _HOW


def test_register_seam_signatures_are_frozen() -> None:
    drift = _diff(dict(FROZEN_REGISTER_SEAMS), dict(_tree_register_manifest()))
    assert not drift, "\n".join(drift) + _HOW


def test_provider_registries_are_frozen() -> None:
    registries: dict[str, str] = {}
    methods: dict[str, tuple[str, ...]] = {}
    for path, text in _sources().items():
        registries.update(provider_registries(text, _module(path)))
        methods.update(registry_register_methods(text, _module(path)))
    drift = _diff(dict(FROZEN_PROVIDER_REGISTRIES), dict(registries))
    drift += _diff(dict(FROZEN_REGISTRY_REGISTER_METHODS), dict(methods))
    assert not drift, "\n".join(drift) + _HOW


def test_consumer_originated_frames_are_frozen() -> None:
    types, keys = consumer_frames(CONSUMERS.read_text())
    assert types == FROZEN_CONSUMER_FRAME_TYPES, f"frame types drifted: {sorted(types)}{_HOW}"
    assert keys == FROZEN_CONSUMER_ENVELOPE_KEYS, f"envelope keys drifted: {sorted(keys)}{_HOW}"


def test_consumer_frame_types_do_not_collide_with_broadcast_events() -> None:
    """A consumer frame reusing a broadcast name would be two contracts behind one name."""
    from tests.apps.sync.test_broadcast import FROZEN_WS_EVENT_TYPES

    assert not (FROZEN_CONSUMER_FRAME_TYPES & set(FROZEN_WS_EVENT_TYPES))


# ---------------------------------------------------------------------------
# Negative controls: each scanner sees a deliberate rename in real source.
# ---------------------------------------------------------------------------


def test_negative_control_signal_kwarg_rename_is_seen() -> None:
    text = (SRC / "apps" / "projects" / "models.py").read_text()
    signals = {"task_status_changed"}
    assert "old_status" in dispatched_kwargs(text, signals)["task_status_changed"]
    mutated = text.replace("old_status=", "previous_status=")
    assert "old_status" not in dispatched_kwargs(mutated, signals)["task_status_changed"]


def test_negative_control_splat_payload_key_rename_is_seen() -> None:
    text = (SRC / "apps" / "webhooks" / "tasks.py").read_text()
    signals = {"webhook_auto_deactivated"}
    assert "webhook_id" in dispatched_kwargs(text, signals)["webhook_auto_deactivated"]
    mutated = text.replace('"webhook_id":', '"hook_id":')
    assert "webhook_id" not in dispatched_kwargs(mutated, signals)["webhook_auto_deactivated"]


def test_negative_control_signal_rename_is_seen() -> None:
    text = (SRC / "apps" / "projects" / "signals.py").read_text()
    assert "risk_changed" in declared_signals(text)
    assert "risk_changed" not in declared_signals(text.replace("risk_changed =", "risk_updated ="))


def test_negative_control_register_signature_change_is_seen() -> None:
    path = SRC / "apps" / "projects" / "schema_migrations.py"
    text = path.read_text()
    module = _module(path)
    live = register_seams(text, module)
    mutated = register_seams(
        text.replace("def register_surface(surface", "def register_surface(name"), module
    )
    assert _diff(dict(live), dict(mutated))


def test_negative_control_consumer_frame_rename_is_seen() -> None:
    text = CONSUMERS.read_text()
    types, _ = consumer_frames(text.replace('"resync_required"', '"resync_needed"'))
    assert types != FROZEN_CONSUMER_FRAME_TYPES
    _, keys = consumer_frames(text.replace('"replayed": True', '"is_replay": True'))
    assert keys != FROZEN_CONSUMER_ENVELOPE_KEYS


@pytest.mark.parametrize(
    "frame",
    [
        "frame",
        '{**base, "seq": None}',
        "{key: 1}",
        '{"event_type": RESYNC, "seq": None}',
    ],
)
def test_negative_control_unreadable_consumer_frame_is_seen(frame: str) -> None:
    text = (
        CONSUMERS.read_text() + f"\n\nasync def _extra(self):\n    await self.send_json({frame})\n"
    )
    types, keys = consumer_frames(text)
    assert SPLAT in types | keys


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("TASK_LINK_PROVIDERS = ", "LINK_PROVIDERS = "),
        ("def register(self, key: str", "def register(self, name: str"),
    ],
)
def test_negative_control_registry_rename_is_seen(old: str, new: str) -> None:
    path = SRC / "apps" / "integrations" / "registry.py"
    text = path.read_text()
    module = _module(path)
    assert old in text

    def scan(source: str) -> dict[str, object]:
        return {
            **provider_registries(source, module),
            **registry_register_methods(source, module),
        }

    assert _diff(scan(text), scan(text.replace(old, new)))
