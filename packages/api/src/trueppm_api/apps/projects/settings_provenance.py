"""Which scope decided each inherited setting, and may a project change it (ADR-1762, #2660).

Every setting that cascades Workspace → Program → Project already has a resolver that
returns its *value*. This module answers the two questions a value cannot: which scope
supplied it, and whether a lower scope is allowed to change it. It holds one registry,
:data:`INHERITED_SETTINGS`, which feeds both the ``<setting>_source`` fields on the project
and program serializers and the composed ``GET /projects/{id}/settings/`` read, so the two
cannot name different scopes for the same value.

**A source never claims a decision nobody recorded.** The workspace columns are non-null,
so ``workspace`` means "the value stored on the workspace", not "an administrator chose
it". Methodology is non-null on every scope, so an unlocked project always reads
``project`` even when nobody picked the value. ``default`` is used only where no scope
stores anything.

The resolvers' own lock helpers are called here rather than restated, so a change to when a
workspace policy locks a setting moves the value and its source together.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from django.db.models import TextChoices
from rest_framework import serializers

from trueppm_api.apps.projects.program_access import program_of

if TYPE_CHECKING:
    from trueppm_api.apps.projects.models import Program, Project
    from trueppm_api.apps.workspace.models import Workspace


class SettingSource(TextChoices):
    """The scope that supplied a resolved value, widest first."""

    INSTANCE = "instance", "Instance"
    WORKSPACE = "workspace", "Workspace"
    PROGRAM = "program", "Program"
    PROJECT = "project", "Project"
    DEFAULT = "default", "Built-in default"


class SettingLock(TextChoices):
    """Why a project cannot change a resolved value."""

    #: The workspace policy for this setting is "inherit": the workspace value applies.
    INHERIT_POLICY = "inherit_policy", "Workspace policy: inherit"
    #: The workspace policy is "enforce" and an enforcement provider is active.
    ENFORCE_POLICY = "enforce_policy", "Workspace policy: enforce"
    #: A wider scope said no to a setting where any scope may refuse for those below it.
    PARENT_DENIAL = "parent_denial", "Turned off by a wider scope"
    #: Set by the operator in the deployment, outside every scope in the application.
    INSTANCE = "instance", "Set by the operator"


#: ``False`` = unlocked, ``True`` = the workspace value is mandatory, ``None`` = the
#: enforcement provider raised, so the resolver returned the stricter of the two answers.
LockState = bool | None


def _is_set(value: Any) -> bool:
    """NULL means inherit; an explicit ``False`` or ``[]`` is a decision."""
    return value is not None


def _own_scope(obj: Program | Project) -> str:
    from trueppm_api.apps.projects.models import Program

    return SettingSource.PROGRAM if isinstance(obj, Program) else SettingSource.PROJECT


def _override_source(
    obj: Program | Project, key: str, is_set: Callable[[Any], bool] = _is_set
) -> tuple[str, Any]:
    """The nearest scope holding a value for ``key``, and that value, ignoring any lock."""
    own = getattr(obj, key)
    if is_set(own):
        return _own_scope(obj), own
    program = program_of(obj)
    if program is not None and is_set(getattr(program, key)):
        return SettingSource.PROGRAM, getattr(program, key)
    return SettingSource.WORKSPACE, None


def _locked_or_nearest(
    obj: Program | Project,
    key: str,
    lock: LockState,
    *,
    effective: Callable[[], Any],
    normalize: Callable[[Any], Any],
) -> str:
    """Source for the settings whose lock can be *unknown* (sharing, attachments, history).

    When the enforcement provider raises, those resolvers return the stricter of the
    override and the workspace value. The override is only the source if it is what came
    out; otherwise the workspace value is what held the result back.
    """
    if lock:
        return SettingSource.WORKSPACE
    source, value = _override_source(obj, key)
    if lock is None and source != SettingSource.WORKSPACE and normalize(value) != effective():
        return SettingSource.WORKSPACE
    return source


def _methodology_lock(workspace: Workspace) -> LockState:
    from trueppm_api.apps.projects.methodology import methodology_override_locked

    return methodology_override_locked(workspace)


def _methodology_source(obj: Program | Project, workspace: Workspace) -> str:
    if _methodology_lock(workspace):
        return SettingSource.WORKSPACE
    return _override_source(obj, "methodology", bool)[0]


def _iteration_label_lock(workspace: Workspace) -> LockState:
    from trueppm_api.apps.projects.iteration_label import terminology_enforcement_active
    from trueppm_api.apps.workspace.models import TermOverridePolicy

    return (
        workspace.iteration_label_override_policy == TermOverridePolicy.ENFORCE
        and terminology_enforcement_active()
    )


def _iteration_label_source(obj: Program | Project, workspace: Workspace) -> str:
    if not _iteration_label_lock(workspace):
        source, _ = _override_source(obj, "iteration_label", bool)
        if source != SettingSource.WORKSPACE:
            return source
    return SettingSource.WORKSPACE if workspace.iteration_label else SettingSource.DEFAULT


def _calendar_lock(workspace: Workspace) -> LockState:
    from trueppm_api.apps.projects.calendar_settings import calendar_override_locked

    return calendar_override_locked(workspace)


def _calendar_source(obj: Program | Project, workspace: Workspace) -> str:
    from trueppm_api.apps.projects.calendar_settings import resolve_calendar_source

    source = resolve_calendar_source(obj, workspace=workspace)
    # ``calendar_source`` shipped with its own word for "nothing set anywhere".
    return SettingSource.DEFAULT if source == "system_default" else source


def _duration_lock(workspace: Workspace) -> LockState:
    from trueppm_api.apps.projects.task_duration_settings import _enforced

    return _enforced(workspace)


def _duration_source(obj: Program | Project, workspace: Workspace) -> str:
    from trueppm_api.apps.projects.task_duration_settings import DURATION_POLICY_FIELD

    if _duration_lock(workspace):
        return SettingSource.WORKSPACE
    return _override_source(obj, DURATION_POLICY_FIELD, bool)[0]


def _sharing_lock(workspace: Workspace) -> LockState:
    from trueppm_api.apps.projects.sharing_settings import _lock_state

    return _lock_state(workspace)


def _sharing_source(field: str) -> Callable[[Program | Project, Workspace], str]:
    def source(obj: Program | Project, workspace: Workspace) -> str:
        from trueppm_api.apps.projects.sharing_settings import resolve_effective_sharing

        return _locked_or_nearest(
            obj,
            field,
            _sharing_lock(workspace),
            effective=lambda: resolve_effective_sharing(obj, field, workspace=workspace),
            normalize=bool,
        )

    return source


def _attachment_lock(workspace: Workspace) -> LockState:
    from trueppm_api.apps.projects.attachment_policy import _lock_state

    return _lock_state(workspace)


def _attachments_enabled_source(obj: Program | Project, workspace: Workspace) -> str:
    from trueppm_api.apps.projects.attachment_policy import resolve_attachments_enabled

    return _locked_or_nearest(
        obj,
        "attachments_enabled",
        _attachment_lock(workspace),
        effective=lambda: resolve_attachments_enabled(obj, workspace=workspace),
        normalize=bool,
    )


def _attachment_types_source(obj: Program | Project, workspace: Workspace) -> str:
    from trueppm_api.apps.projects.attachment_policy import (
        _apply_denylist,
        resolve_effective_attachment_types,
    )

    return _locked_or_nearest(
        obj,
        "allowed_attachment_types",
        _attachment_lock(workspace),
        effective=lambda: resolve_effective_attachment_types(obj, workspace=workspace),
        normalize=_apply_denylist,
    )


def _mc_history_lock(workspace: Workspace) -> LockState:
    from trueppm_api.apps.scheduling.forecast_history_settings import _lock_state

    return _lock_state(workspace)


def _mc_history_source(field: str) -> Callable[[Program | Project, Workspace], str]:
    def source(obj: Program | Project, workspace: Workspace) -> str:
        from trueppm_api.apps.scheduling.forecast_history_settings import (
            _clamp,
            resolve_effective_mc_history,
        )

        return _locked_or_nearest(
            obj,
            field,
            _mc_history_lock(workspace),
            effective=lambda: resolve_effective_mc_history(obj, field, workspace=workspace),
            normalize=lambda value: _clamp(field, value),
        )

    return source


def _estimation_scale_source(obj: Program | Project, workspace: Workspace) -> str:
    from trueppm_api.apps.projects.estimation_scale import resolve_estimation_scale_source

    return resolve_estimation_scale_source(obj, workspace=workspace)


def _near_critical_source(obj: Program | Project, workspace: Workspace) -> str:
    from trueppm_api.apps.projects.near_critical_threshold import (
        resolve_near_critical_threshold_source,
    )

    return resolve_near_critical_threshold_source(obj)


def _sprint_picker_source(obj: Program | Project, workspace: Workspace) -> str:
    from trueppm_api.apps.projects.sprint_picker_settings import (
        resolve_sprint_picker_ready_only_source,
    )

    return resolve_sprint_picker_ready_only_source(obj, workspace=workspace)


def _mcp_source(obj: Program | Project, workspace: Workspace) -> str:
    """The widest scope that refused, or ``workspace`` when none did.

    This cascade is an AND, so "nearest scope wins" does not apply. When several scopes
    refuse, the widest is named because clearing a narrower one changes nothing. A
    narrower scope's explicit "yes" grants nothing, so it is never the source.

    Describes ``effective_mcp_enabled``, which leaves the operator's switch out; the
    composed read reports that switch on its own with the source ``instance``.
    """
    if not workspace.mcp_enabled:
        return SettingSource.WORKSPACE
    program = program_of(obj)
    if program is not None and program.mcp_enabled is False:
        return SettingSource.PROGRAM
    if obj.mcp_enabled is False:
        return _own_scope(obj)
    return SettingSource.WORKSPACE


@dataclass(frozen=True)
class InheritedSetting:
    """One cascading setting.

    Attributes:
        source: Which scope supplied the resolved value.
        lock: Whether a workspace policy makes the workspace value mandatory. ``None``
            for a setting with no such policy.
        policy_field: The ``Workspace`` column holding that policy.
        has_consumer: ``False`` when nothing acts on the resolved value: it is stored
            and served, and at most displayed back.
    """

    source: Callable[[Program | Project, Workspace], str]
    lock: Callable[[Workspace], LockState] | None = None
    policy_field: str | None = None
    has_consumer: bool = True


#: Every cascading setting, keyed by the ``<key>`` in ``effective_<key>``. A test compares
#: this with the serializers, so a new ``effective_*`` field cannot ship without a source.
INHERITED_SETTINGS: dict[str, InheritedSetting] = {
    "methodology": InheritedSetting(
        _methodology_source, _methodology_lock, "methodology_override_policy"
    ),
    "iteration_label": InheritedSetting(
        _iteration_label_source, _iteration_label_lock, "iteration_label_override_policy"
    ),
    "calendar": InheritedSetting(_calendar_source, _calendar_lock, "calendar_override_policy"),
    "estimation_scale": InheritedSetting(_estimation_scale_source),
    "sprint_picker_ready_only_default": InheritedSetting(_sprint_picker_source),
    "task_duration_change_percent_policy": InheritedSetting(
        _duration_source, _duration_lock, "task_duration_change_percent_override_policy"
    ),
    "near_critical_threshold_days": InheritedSetting(_near_critical_source),
    "mc_history_enabled": InheritedSetting(
        _mc_history_source("mc_history_enabled"), _mc_history_lock, "mc_history_override_policy"
    ),
    "mc_history_retention_cap": InheritedSetting(
        _mc_history_source("mc_history_retention_cap"),
        _mc_history_lock,
        "mc_history_override_policy",
    ),
    "mc_history_attribution_audience": InheritedSetting(
        _mc_history_source("mc_history_attribution_audience"),
        _mc_history_lock,
        "mc_history_override_policy",
    ),
    "attachments_enabled": InheritedSetting(
        _attachments_enabled_source, _attachment_lock, "attachments_override_policy"
    ),
    "allowed_attachment_types": InheritedSetting(
        _attachment_types_source, _attachment_lock, "attachments_override_policy"
    ),
    "public_sharing": InheritedSetting(
        _sharing_source("public_sharing"), _sharing_lock, "public_sharing_override_policy"
    ),
    # Stored and resolved, but no access check reads it.
    "allow_guests": InheritedSetting(
        _sharing_source("allow_guests"),
        _sharing_lock,
        "public_sharing_override_policy",
        has_consumer=False,
    ),
    "mcp_enabled": InheritedSetting(_mcp_source),
}


def resolve_setting_source(obj: Program | Project, key: str, *, workspace: Workspace) -> str:
    """Which scope supplied ``effective_<key>`` for ``obj``."""
    return str(INHERITED_SETTINGS[key].source(obj, workspace))


def resolve_setting_lock(project: Project, key: str, *, workspace: Workspace) -> str | None:
    """Why ``project`` cannot change ``key``, or ``None`` when it can.

    About the setting, never the caller: whether *this person* may write it is their role.
    A lock that cannot be read (the provider raised) counts as locked, because the
    resolvers then hold the value to the stricter answer.
    """
    from trueppm_api.apps.projects.mcp_settings import resolve_inherited_mcp_enabled
    from trueppm_api.apps.workspace.models import TermOverridePolicy

    if key == "mcp_enabled":
        # A project may always refuse, but cannot grant over a wider scope's refusal.
        inherited = resolve_inherited_mcp_enabled(project, workspace=workspace)
        return None if inherited else SettingLock.PARENT_DENIAL.value
    setting = INHERITED_SETTINGS[key]
    if setting.lock is None or setting.policy_field is None:
        return None
    if setting.lock(workspace) is False:
        return None
    if getattr(workspace, setting.policy_field) == TermOverridePolicy.INHERIT:
        return SettingLock.INHERIT_POLICY.value
    return SettingLock.ENFORCE_POLICY.value


def resolve_surface_visibility_source(project: Project) -> dict[str, str]:
    """Per surface: ``project`` for an explicit choice, else ``default``.

    Surfaces do not inherit from a program or workspace. Their fallback is computed from
    the methodology in force (ADR-0193), which no scope stores.
    """
    from trueppm_api.apps.projects.surface_visibility import SURFACE_KEYS

    return {
        surface: SettingSource.PROJECT.value
        if getattr(project, f"show_{surface}") is not None
        else SettingSource.DEFAULT.value
        for surface in SURFACE_KEYS
    }


class SettingSourceField(serializers.ChoiceField):
    """Read-only ``<setting>_source`` beside an ``effective_<setting>`` field.

    The setting is read from the field's own name. The parent serializer supplies its
    cached workspace, so a list resolves every row without another query.
    """

    def __init__(self, **kwargs: Any) -> None:
        kwargs["choices"] = SettingSource.choices
        kwargs["read_only"] = True
        kwargs["source"] = "*"
        kwargs.setdefault(
            "help_text",
            "Which scope supplied the matching `effective_` value. `workspace` means the "
            "value stored on the workspace, which may never have been changed from its "
            "initial value; `default` means no scope stores one.",
        )
        super().__init__(**kwargs)

    def to_representation(self, value: Any) -> str:
        assert self.field_name is not None
        parent: Any = self.parent
        key = self.field_name.removesuffix("_source")
        return resolve_setting_source(value, key, workspace=parent.settings_workspace())
