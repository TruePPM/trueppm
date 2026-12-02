"""Workspace → Program → Project sharing-settings resolution (ADR-0135, #978).

``public_sharing`` (anyone with the link can view, no sign-in) and ``allow_guests``
(external collaborators) are set at the workspace by default and may be overridden
per program/project. The *effective* value is resolved here, computed-on-read
(ADR-0108) — there is no stored/denormalized effective column to keep in sync.
Clients (web, mobile, MCP) read the serializer's ``effective_public_sharing`` /
``effective_allow_guests``; they never re-implement this precedence.

Precedence: project override → program override → workspace value.
``inherited_*`` answers "what would I get if this scope's override were cleared?"
(i.e. the parent's effective value) and drives the settings "Inherit (On/Off)"
affordance.

``ENFORCE`` (a workspace admin locking sharing so lower scopes cannot *loosen* it)
is an Enterprise capability. OSS ships the neutral hook below and registers no
provider, so ``ENFORCE`` degrades to ``SUGGEST`` (no lock) — a program/project may
freely loosen or tighten. trueppm-enterprise registers a provider in its
``AppConfig.ready()`` — the integrations-registry idiom (ADR-0029/0049), mirroring
``iteration_label.register_terminology_enforcement_provider``. OSS never imports
enterprise.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import TYPE_CHECKING

from django.conf import settings

from trueppm_api.core.extension_providers import (
    guard_single_provider,
    invoke_extension_provider,
)

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Program, Project
    from trueppm_api.apps.workspace.models import Workspace

#: The two inheritable sharing booleans. The field name is identical on
#: Workspace (non-null root), Program, and Project (nullable override), so the
#: resolver below is field-agnostic.
SHARING_FIELDS = ("public_sharing", "allow_guests")

# Enterprise registers a zero-arg predicate that returns True when sharing
# enforcement is licensed/active. OSS leaves it None → enforcement inactive, so
# ENFORCE behaves as SUGGEST (no lock).
_ENFORCEMENT_PROVIDER: Callable[[], bool] | None = None


def register_sharing_enforcement_provider(provider: Callable[[], bool] | None) -> None:
    """Register (or clear) the sharing-enforcement provider. Enterprise calls this."""
    global _ENFORCEMENT_PROVIDER
    _ENFORCEMENT_PROVIDER = guard_single_provider(
        _ENFORCEMENT_PROVIDER, provider, "sharing enforcement"
    )


# What the helper hands back when the provider raised. Not ``None``: a provider that
# *returns* ``None`` answered "inactive" and must not take the fail-closed path.
_RAISED: object = object()


def _provider_state() -> bool | None:
    """The registered provider's answer; ``None`` when it raised (unknown)."""
    if _ENFORCEMENT_PROVIDER is None:
        return False
    # Fails closed (#3866): "unknown" must stay distinct from "inactive" so the
    # resolvers below can pick the stricter value instead of dropping the lock.
    answer = invoke_extension_provider(
        _ENFORCEMENT_PROVIDER, hook="sharing enforcement", fallback=_RAISED
    )
    return None if answer is _RAISED else bool(answer)


def sharing_enforcement_active() -> bool:
    """True only when an enterprise provider is registered AND reports active.

    OSS has no provider → always False, so a workspace ``ENFORCE`` policy never
    locks downstream sharing overrides in the community edition.
    """
    return _provider_state() is True


def public_sharing_instance_enabled() -> bool:
    """Operator-level kill switch (ADR-0245) — public sharing org-wide, on or off.

    This is a strictly *coarser* gate than :func:`resolve_effective_sharing`: it
    answers "does this instance serve public links at all", before any
    workspace/program/project policy is consulted. The share views check it first
    and answer 404 (not 410) because it fires before token resolution and so
    cannot distinguish a real token from a forged one.

    It lives here rather than in the views because it is half of the answer to
    "will a link I mint actually resolve?", and non-view callers need to ask that
    question too — ``create_demo_share_link`` does, so it can refuse to print a
    URL the instance will never serve (#2781).
    """
    return bool(getattr(settings, "TRUEPPM_PUBLIC_BOARD_SHARING_ENABLED", True))


def default_share_link_expiry_days() -> int:
    """Days a minted link lasts when the caller does not say (#3177).

    Applies only when ``expires_at`` is **absent** from the request. An explicit
    ``null`` still mints a link that never expires — a standing wallboard or embed is
    a real use case and this is a default, not a ceiling.

    Why a default at all: the share *serve* path is thorough — it re-checks the kill
    switch, revocation, expiry, project Trash and the ADR-0135 policy on every read —
    but all of that is someone remembering to act. A link nobody revokes serves
    delivery status to whoever still holds the URL, including after they leave. The
    web dialog already prefills a 30-day nudge, so this closes the gap for callers
    that are not the dialog: agent tokens, MCP clients, integrators and scripts, which
    previously minted a permanent link by saying nothing.

    ``0`` or a negative value restores the pre-#3177 behavior (omitted means never)
    for an operator who wants it.
    """
    return int(getattr(settings, "TRUEPPM_SHARE_LINK_DEFAULT_EXPIRY_DAYS", 90))


def _lock_state(workspace: Workspace) -> bool | None:
    """Whether the workspace value is a hard ceiling (Enterprise lock active).

    ``None`` means the policy is ``ENFORCE`` but the provider raised. This seam
    decides anonymous exposure, so it fails closed: each resolver then returns
    ``True`` only if both the locked and the unlocked answer are ``True``.
    """
    from trueppm_api.apps.workspace.models import TermOverridePolicy

    if workspace.public_sharing_override_policy != TermOverridePolicy.ENFORCE:
        return False
    return _provider_state()


def resolve_effective_sharing(
    obj: Program | Project,
    field: str,
    *,
    workspace: Workspace | None = None,
) -> bool:
    """Resolve the effective value of ``field`` for a program or project.

    ``workspace`` may be passed to avoid re-loading the singleton per object when
    resolving a list (the serializer caches it once); otherwise it is loaded here.
    """
    from trueppm_api.apps.workspace.models import Workspace

    if workspace is None:
        workspace = Workspace.load()

    ws_value = bool(getattr(workspace, field))
    lock = _lock_state(workspace)
    if lock:
        # Enterprise lock: the workspace value wins regardless of lower overrides.
        return ws_value

    own = getattr(obj, field)  # nullable override on Program/Project
    value = bool(own) if own is not None else _parent_value(obj, field, workspace=workspace)
    # Fails closed (#3866): lock unknown → never more open than either answer.
    return value and ws_value if lock is None else value


def resolve_inherited_sharing(
    obj: Program | Project,
    field: str,
    *,
    workspace: Workspace | None = None,
) -> bool:
    """Value ``obj`` would inherit if its own override were cleared.

    Drives the settings "Inherit (On/Off)" affordance — it deliberately skips
    ``obj``'s own override and resolves from the parent up. Under an active
    Enterprise lock the inherited value is the (ceiling) workspace value.
    """
    from trueppm_api.apps.workspace.models import Workspace

    if workspace is None:
        workspace = Workspace.load()

    lock = _lock_state(workspace)
    if lock:
        return bool(getattr(workspace, field))
    value = _parent_value(obj, field, workspace=workspace)
    # Fails closed (#3866): lock unknown → never more open than either answer.
    return value and bool(getattr(workspace, field)) if lock is None else value


def _parent_value(
    obj: Program | Project,
    field: str,
    *,
    workspace: Workspace,
) -> bool:
    """Resolve ``field`` from ``obj``'s parent scope up to the workspace.

    A Program's parent is the workspace. A Project's parent is its program (whose
    own override resolves up to the workspace) or, if standalone, the workspace.
    """
    # Local import keeps this module import-safe from migrations.
    from trueppm_api.apps.projects.program_access import program_of

    # A Program's parent is the workspace (no intermediate scope); a Project's
    # parent is its program, if it has one.
    # A program deleted after ``obj`` was loaded resolves as standalone (#5093).
    program: Program | None = program_of(obj)

    if program is not None:
        program_override = getattr(program, field)
        if program_override is not None:
            return bool(program_override)

    return bool(getattr(workspace, field))
