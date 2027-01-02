"""Freeze the shape of the public contract surfaces nothing else pins (#4387).

``FROZEN_WS_EVENT_TYPES`` freezes broadcast event names and the webhook catalog is
capped, but three other surfaces a client or the Enterprise repo builds against had
no guard, so a rename stayed green in OSS CI and broke the far side silently:

* **Extension signals.** An Enterprise receiver takes the kwargs a
  ``dispatch_extension_signal()`` call site sends. Rename one and the receiver raises
  ``TypeError``, ``dispatch_extension_signal()`` logs and swallows it, and the
  Enterprise feature goes dead with both repos green. The kwargs are read from the
  call sites by AST, so the manifest tracks what is really sent, not what a
  docstring says. Every site is compared on its own: a union across sites would
  hide a kwarg dropped from one of them.
* **``register_*`` seams.** Enterprise calls these by name and position at startup.
* **Consumer-originated WebSocket frames.** ``resync_required`` and the
  ``replayed`` envelope key are sent by ``sync/consumers.py`` itself, never through
  ``broadcast_board_event()``, so the broadcast freeze scan never sees them.
  Each frame's envelope and payload keys are frozen per send site, and a raw
  ``self.send()``, which the frame scan cannot read, is refused.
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
    "capabilities_changed": frozenset({"changes"}),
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
    "time_entry_changed": frozenset({"change_id", "entry_id", "owner_id"}),
    "timesheet_review_changed": frozenset(
        {"actor_id", "from_status", "submission_id", "to_status", "user_id", "week_start"}
    ),
    "webhook_auto_deactivated": frozenset(
        {
            "deactivated_at",
            "failure_count",
            "program_id",
            "project_id",
            "reason",
            "user_id",
            "webhook_id",
        }
    ),
}

#: ``module:register_name -> signature`` as ``_param_names`` renders it. Enterprise
#: calls these at startup; a renamed parameter breaks a keyword call, a reordered one a
#: positional one, and a new ``*`` or a lost ``=`` (default) breaks either.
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
    "apps.taskruns.attribution:register_initiator_rule": ("task_name", "rule"),
}

_ENVELOPE = frozenset({"event_type", "payload", "protocol_version", "seq"})

#: ``frame -> (envelope keys, payload keys)`` for every ``send_json`` in
#: ``sync/consumers.py``. The frame is its literal ``event_type``, or ``relay:<name>``
#: when type and payload are both forwarded from ``<name>``; a relayed payload belongs
#: to the broadcast event, so its keys are not frozen here (``None``).
FROZEN_CONSUMER_FRAMES: dict[str, tuple[frozenset[str], frozenset[str] | None]] = {
    "relay:event": (_ENVELOPE, None),
    "relay:row": (_ENVELOPE | {"replayed"}, None),
    "resync_required": (_ENVELOPE, frozenset({"latest_seq"})),
}

#: Every WebSocket consumer class. A new one sends frames the scan above does not read.
FROZEN_CONSUMER_CLASSES: frozenset[str] = frozenset(
    {"apps.sync.consumers:ProjectConsumer", "asgi:_CloseConsumer"}
)


#: ``module:NAME -> registry class`` for every module-level provider registry.
FROZEN_PROVIDER_REGISTRIES: dict[str, str] = {
    "apps.integrations.external_sources:EXTERNAL_TASK_SOURCES": "ProviderRegistry",
    "apps.integrations.registry:NOTIFICATION_CHANNELS": "ProviderRegistry",
    "apps.integrations.registry:OUTGOING_CHANNEL_PROVIDERS": "ProviderRegistry",
    "apps.integrations.registry:TASK_LINK_PROVIDERS": "ProviderRegistry",
    "workflows.registry:WORKFLOWS": "WorkflowRegistry",
}

#: ``module:Class.register -> signature`` as ``_param_names`` renders it (``self`` included).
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


def _targets(node: ast.Assign | ast.AnnAssign) -> list[ast.expr]:
    return node.targets if isinstance(node, ast.Assign) else [node.target]


def declared_signals(source: str) -> set[str]:
    """Module-level names bound to ``Signal()`` / ``django.dispatch.Signal()``."""
    names: set[str] = set()
    for node in ast.parse(source).body:
        if not (isinstance(node, ast.Assign | ast.AnnAssign) and isinstance(node.value, ast.Call)):
            continue
        if _callee_name(node.value.func) != "Signal":
            continue
        names.update(t.id for t in _targets(node) if isinstance(t, ast.Name))
    return names


def _splat_keys(scope: ast.AST | None, name: str) -> set[str]:
    """Keys of ``**name``, when the enclosing function builds it as one dict literal.

    Anything else (no literal, two assignments, a later mutation, a non-constant key,
    a nested ``**``) is ``SPLAT``: the keys sent cannot be known from the source.
    """
    if scope is None:
        return {SPLAT}
    values: list[ast.expr | None] = []
    for node in ast.walk(scope):
        if isinstance(node, ast.Assign | ast.AnnAssign):
            values += [node.value for t in _targets(node) if _callee_name(t) == name]
        if (
            isinstance(node, ast.Subscript)
            and not isinstance(node.ctx, ast.Load)
            and _callee_name(node.value) == name
        ):
            return {SPLAT}
        if isinstance(node, ast.AugAssign) and _callee_name(node.target) == name:
            return {SPLAT}
        if (
            isinstance(node, ast.Attribute)
            and node.attr in {"clear", "pop", "popitem", "setdefault", "update"}
            and _callee_name(node.value) == name
        ):
            return {SPLAT}
    if len(values) != 1 or not isinstance(values[0], ast.Dict):
        return {SPLAT}
    return _literal_keys(values[0])


def _literal_keys(node: ast.Dict) -> set[str]:
    return {
        k.value if isinstance(k, ast.Constant) and isinstance(k.value, str) else SPLAT
        for k in node.keys
    }


def dispatched_kwargs(source: str, signals: set[str]) -> dict[str, list[frozenset[str]]]:
    """``signal -> kwargs of each dispatch site``, ``sender`` excluded.

    Sites are ``dispatch_extension_signal(sig, ...)`` and ``sig.send(...)``. A helper
    call whose signal is not a declared name is filed under ``SPLAT``, so it fails the
    freeze instead of being skipped.
    """
    found: dict[str, list[frozenset[str]]] = {}
    tree = ast.parse(source)
    scopes: dict[ast.AST, ast.AST] = {}
    # ast.walk is breadth-first, so an inner function overwrites its outer one.
    for fn in ast.walk(tree):
        if isinstance(fn, ast.FunctionDef | ast.AsyncFunctionDef):
            scopes.update(dict.fromkeys(ast.walk(fn), fn))
    for node in ast.walk(tree):
        if not isinstance(node, ast.Call):
            continue
        func = node.func
        if _callee_name(func) == "dispatch_extension_signal":
            signal = _callee_name(node.args[0]) if node.args else None
            if signal not in signals:
                signal = SPLAT
        elif (
            isinstance(func, ast.Attribute)
            and func.attr in {"send", "send_robust"}
            and _callee_name(func.value) in signals
        ):
            signal = _callee_name(func.value)
        else:
            continue
        keys: set[str] = set()
        for kw in node.keywords:
            if kw.arg is None:
                if isinstance(kw.value, ast.Name):
                    keys |= _splat_keys(scopes.get(node), kw.value.id)
                else:
                    keys.add(SPLAT)
            elif kw.arg != "sender":
                keys.add(kw.arg)
        found.setdefault(str(signal), []).append(frozenset(keys))
    return found


def signal_drift(
    frozen: dict[str, frozenset[str]], sites: dict[str, list[frozenset[str]]]
) -> list[str]:
    """Compare every dispatch site with the manifest; ``sites`` has every declared signal."""
    out = [f"removed or renamed: {s}" for s in sorted(frozen.keys() - sites.keys())]
    out += [f"added or unreadable: {s} = {sites[s]!r}" for s in sorted(sites.keys() - frozen)]
    for signal in sorted(frozen.keys() & sites.keys()):
        expected = frozen[signal]
        if not sites[signal] and expected:
            out.append(f"no dispatch site left: {signal}")
        out += [
            f"changed: {signal}: frozen {sorted(expected)}, one site sends {sorted(keys)}"
            for keys in sites[signal]
            if keys != expected
        ]
    return out


def _param_names(node: ast.FunctionDef | ast.AsyncFunctionDef) -> tuple[str, ...]:
    """Parameters as ``inspect.Signature`` lays them out: ``/`` and ``*`` separators,
    and a trailing ``=`` on each parameter that has a default.

    Making a parameter keyword-only or positional-only, or dropping its default,
    breaks an Enterprise call without renaming anything. Default values are not frozen.
    """
    a = node.args
    positional = [*a.posonlyargs, *a.args]
    first_default = len(positional) - len(a.defaults)
    params = [p.arg + ("=" if i >= first_default else "") for i, p in enumerate(positional)]
    if a.posonlyargs:
        params.insert(len(a.posonlyargs), "/")
    if a.vararg:
        params.append("*" + a.vararg.arg)
    elif a.kwonlyargs:
        params.append("*")
    params += [
        p.arg + ("" if default is None else "=")
        for p, default in zip(a.kwonlyargs, a.kw_defaults, strict=True)
    ]
    if a.kwarg:
        params.append("**" + a.kwarg.arg)
    return tuple(params)


def provider_registries(source: str, module: str) -> dict[str, str]:
    """Module-level ``NAME = <Registry class>(...)`` assignments."""
    out: dict[str, str] = {}
    for node in ast.parse(source).body:
        if not (isinstance(node, ast.Assign | ast.AnnAssign) and isinstance(node.value, ast.Call)):
            continue
        cls = _callee_name(node.value.func)
        if cls not in _REGISTRY_CLASSES:
            continue
        out.update({f"{module}:{t.id}": cls for t in _targets(node) if isinstance(t, ast.Name)})
    return out


def registry_register_methods(source: str, module: str) -> dict[str, tuple[str, ...]]:
    """``register()`` parameters of each registry class defined in the module."""
    return {
        f"{module}:{node.name}.register": _param_names(item)
        for node in ast.parse(source).body
        if isinstance(node, ast.ClassDef) and node.name in _REGISTRY_CLASSES
        for item in node.body
        if isinstance(item, ast.FunctionDef | ast.AsyncFunctionDef) and item.name == "register"
    }


def register_seams(source: str, module: str) -> dict[str, tuple[str, ...]]:
    """Module-level public ``def register_*`` and their parameter names, in order."""
    seams: dict[str, tuple[str, ...]] = {}
    for node in ast.parse(source).body:
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef) and node.name.startswith(
            "register_"
        ):
            seams[f"{module}:{node.name}"] = _param_names(node)
    return seams


Frame = tuple[str, frozenset[str], frozenset[str] | None]


def _relay_source(value: ast.expr | None, key: str) -> str | None:
    """``x`` when ``value`` is exactly ``x.get("<key>")`` or ``x["<key>"]`` for a relay name."""
    name: str | None = None
    arg: ast.expr | None = None
    if (
        isinstance(value, ast.Call)
        and isinstance(value.func, ast.Attribute)
        and value.func.attr == "get"
        and len(value.args) == 1
        and not value.keywords
    ):
        name, arg = _callee_name(value.func.value), value.args[0]
        allowed = "event"
    elif isinstance(value, ast.Subscript):
        name, arg = _callee_name(value.value), value.slice
        allowed = "row"
    else:
        return None
    if name == allowed and isinstance(arg, ast.Constant) and arg.value == key:
        return name
    return None


def consumer_frames(source: str) -> list[Frame]:
    """``(frame, envelope keys, payload keys)`` for every ``send_json`` call.

    Anything the scan cannot read (a non-literal frame, a ``**`` splat, a computed
    key, an ``event_type`` or payload that is neither a literal nor one of the two
    relays) is recorded as ``SPLAT``, so it fails the freeze instead of passing unseen.
    The relays are ``event.get(...)`` and ``row[...]``, which forward a broadcast type
    that ``FROZEN_WS_EVENT_TYPES`` owns.
    """
    frames: list[Frame] = []
    for node in ast.walk(ast.parse(source)):
        if not (isinstance(node, ast.Call) and _callee_name(node.func) == "send_json"):
            continue
        if not (node.args and isinstance(node.args[0], ast.Dict)):
            frames.append((SPLAT, frozenset({SPLAT}), None))
            continue
        literal = node.args[0]
        fields = {
            k.value: v
            for k, v in zip(literal.keys, literal.values, strict=True)
            if isinstance(k, ast.Constant) and isinstance(k.value, str)
        }
        event_type, payload = fields.get("event_type"), fields.get("payload")
        frame = SPLAT
        payload_keys: frozenset[str] | None = frozenset({SPLAT})
        relay = _relay_source(event_type, "event_type")
        if relay:
            frame = f"relay:{relay}"
            if _relay_source(payload, "payload") == relay:
                payload_keys = None
        elif isinstance(event_type, ast.Constant) and isinstance(event_type.value, str):
            frame = event_type.value
            if isinstance(payload, ast.Dict):
                payload_keys = frozenset(_literal_keys(payload))
        frames.append((frame, frozenset(_literal_keys(literal)), payload_keys))
    return frames


def consumer_frame_drift(frames: list[Frame]) -> list[str]:
    """Compare every send site with the manifest, so one site cannot hide behind another."""
    out = [
        f"frame no longer sent: {name}"
        for name in sorted(FROZEN_CONSUMER_FRAMES.keys() - {f[0] for f in frames})
    ]
    out += [
        f"changed: {name}: envelope {sorted(envelope)}, payload "
        f"{None if payload is None else sorted(payload)}"
        for name, envelope, payload in frames
        if FROZEN_CONSUMER_FRAMES.get(name) != (envelope, payload)
    ]
    return out


def raw_sends(source: str) -> list[int]:
    """Lines that send to the socket without ``send_json``, unseen by ``consumer_frames``."""
    return [
        node.lineno
        for node in ast.walk(ast.parse(source))
        if isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr in {"send", "base_send", "websocket_send"}
        and (
            _callee_name(node.func.value) == "self"
            or (
                isinstance(node.func.value, ast.Call)
                and _callee_name(node.func.value.func) == "super"
            )
        )
    ]


def consumer_classes(source: str, module: str) -> set[str]:
    """Classes deriving from a ``*Consumer`` base."""
    return {
        f"{module}:{node.name}"
        for node in ast.walk(ast.parse(source))
        if isinstance(node, ast.ClassDef)
        and any((_callee_name(base) or "").endswith("Consumer") for base in node.bases)
    }


# ---------------------------------------------------------------------------
# Tree walks
# ---------------------------------------------------------------------------


def _sources() -> dict[Path, str]:
    return {p: p.read_text() for p in sorted(SRC.rglob("*.py")) if "migrations" not in p.parts}


def _module(path: Path) -> str:
    return ".".join(path.relative_to(SRC).with_suffix("").parts)


def _tree_signal_sites() -> dict[str, list[frozenset[str]]]:
    sources = _sources()
    signals: set[str] = set()
    for text in sources.values():
        signals |= declared_signals(text)
    sites: dict[str, list[frozenset[str]]] = {s: [] for s in signals}
    for text in sources.values():
        for sig, keys in dispatched_kwargs(text, signals).items():
            sites.setdefault(sig, []).extend(keys)
    return sites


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
    sites = _tree_signal_sites()
    assert not any(SPLAT in keys for group in sites.values() for keys in group), (
        "a dispatch site splats **kwargs, so its payload cannot be frozen; pass keywords"
    )
    drift = signal_drift(FROZEN_EXTENSION_SIGNALS, sites)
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
    drift = consumer_frame_drift(consumer_frames(CONSUMERS.read_text()))
    assert not drift, "\n".join(drift) + _HOW


def test_consumers_send_only_through_send_json() -> None:
    classes: set[str] = set()
    for path, text in _sources().items():
        found = consumer_classes(text, _module(path))
        classes |= found
        if found:
            assert not raw_sends(text), f"{path.name}: use send_json, lines {raw_sends(text)}"
    assert classes == FROZEN_CONSUMER_CLASSES, f"consumer classes drifted: {sorted(classes)}{_HOW}"


def test_consumer_frame_types_do_not_collide_with_broadcast_events() -> None:
    """A consumer frame reusing a broadcast name would be two contracts behind one name."""
    from tests.apps.sync.test_broadcast import FROZEN_WS_EVENT_TYPES

    assert not (FROZEN_CONSUMER_FRAMES.keys() & set(FROZEN_WS_EVENT_TYPES))


# ---------------------------------------------------------------------------
# Negative controls: each scanner sees a deliberate rename in real source.
# ---------------------------------------------------------------------------


def test_negative_control_signal_kwarg_rename_is_seen() -> None:
    text = (SRC / "apps" / "projects" / "models.py").read_text()
    signals = {"task_status_changed"}
    assert all("old_status" in k for k in dispatched_kwargs(text, signals)["task_status_changed"])
    mutated = text.replace("old_status=", "previous_status=")
    assert not any(
        "old_status" in k for k in dispatched_kwargs(mutated, signals)["task_status_changed"]
    )


@pytest.mark.parametrize(
    ("module", "signal", "kwarg"),
    [
        ("services.py", "sprint_scope_changed", "scope_change="),
        ("models.py", "risk_changed", "action="),
    ],
)
def test_negative_control_kwarg_dropped_at_one_of_several_sites_is_seen(
    module: str, signal: str, kwarg: str
) -> None:
    text = (SRC / "apps" / "projects" / module).read_text()
    live = dispatched_kwargs(text, {signal})[signal]
    assert len(live) > 1
    # Rename the kwarg in the last dispatch of this signal only.
    head, marker, tail = text.rpartition(f"{signal},")
    mutated = head + marker + tail.replace(kwarg, "renamed_" + kwarg, 1)
    frozen = {signal: FROZEN_EXTENSION_SIGNALS[signal]}
    assert not signal_drift(frozen, {signal: live})
    # Only this signal is declared here, so the file's other signals file under SPLAT.
    renamed = dispatched_kwargs(mutated, {signal})[signal]
    assert len(signal_drift(frozen, {signal: renamed})) == 1


@pytest.mark.parametrize(
    "body",
    [
        "payload = {}\n    payload['a'] = 1",
        "payload = {'a': 1}\n    payload.update(extra)",
        "payload = {**base}",
        "payload = build()",
        "pass",
    ],
)
def test_negative_control_unreadable_splat_is_seen(body: str) -> None:
    source = f"def f():\n    {body}\n    dispatch_extension_signal(sig, sender=None, **payload)\n"
    assert SPLAT in dispatched_kwargs(source, {"sig"})["sig"][0]


def test_negative_control_unresolvable_signal_is_seen() -> None:
    source = "dispatch_extension_signal(pick(), sender=None, a=1)\n"
    assert signal_drift({}, dispatched_kwargs(source, {"sig"}))


def test_negative_control_splat_payload_key_rename_is_seen() -> None:
    text = (SRC / "apps" / "webhooks" / "tasks.py").read_text()
    signals = {"webhook_auto_deactivated"}
    (live,) = dispatched_kwargs(text, signals)["webhook_auto_deactivated"]
    assert "webhook_id" in live
    mutated = text.replace('"webhook_id":', '"hook_id":')
    (renamed,) = dispatched_kwargs(mutated, signals)["webhook_auto_deactivated"]
    assert "webhook_id" not in renamed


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


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ("surface, current_version", "*, surface, current_version"),
        ("surface, current_version", "surface, /, current_version"),
        ("surface, current_version=1", "surface, current_version"),
        ("surface, current_version", "surface, current_version=1"),
        ("surface, *, current_version=1", "surface, *, current_version"),
    ],
)
def test_negative_control_register_parameter_kind_or_default_change_is_seen(
    before: str, after: str
) -> None:
    def scan(params: str) -> dict[str, object]:
        return dict(register_seams(f"def register_surface({params}): ...\n", "m"))

    assert _diff(scan(before), scan(after))


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ('"resync_required"', '"resync_needed"'),
        ('"replayed": True', '"is_replay": True'),
        ('{"latest_seq": head}', '{"head_seq": head}'),
        # One site of three: a union across sites would not see it.
        ('"seq": row["seq"],', ""),
    ],
)
def test_negative_control_consumer_frame_change_is_seen(old: str, new: str) -> None:
    text = CONSUMERS.read_text()
    assert old in text
    assert consumer_frame_drift(consumer_frames(text.replace(old, new, 1)))


@pytest.mark.parametrize(
    "frame",
    [
        "frame",
        '{**base, "seq": None}',
        "{key: 1}",
        '{"event_type": RESYNC, "seq": None}',
        '{"event_type": f"{kind}_required"}',
        '{"event_type": "a" if flag else "b"}',
        '{"event_type": str(kind)}',
        '{"event_type": "resync_" + suffix}',
        '{"event_type": event.get("kind"), "payload": event.get("payload")}',
        '{"event_type": event.get("event_type", "x"), "payload": event.get("payload")}',
        '{"event_type": "resync_required", "payload": body}',
    ],
)
def test_negative_control_unreadable_consumer_frame_is_seen(frame: str) -> None:
    text = f"async def _extra(self):\n    await self.send_json({frame})\n"
    ((name, envelope, payload),) = consumer_frames(text)
    assert SPLAT in {name} | envelope | (payload or frozenset())


@pytest.mark.parametrize(
    "call",
    ["self.send(text_data=body)", "super().send(text_data=body)", "self.base_send(message)"],
)
def test_negative_control_raw_send_is_seen(call: str) -> None:
    text = CONSUMERS.read_text() + f"\n\nasync def _extra(self):\n    await {call}\n"
    assert raw_sends(text)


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
