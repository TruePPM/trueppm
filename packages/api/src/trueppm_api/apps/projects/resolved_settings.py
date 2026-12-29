"""The composed read of a project's configuration (ADR-1762, #2660).

``GET /projects/{id}/settings/`` answers "what is this project configured to do, and which
scope decided it" in one request. It has two parts:

* ``settings`` — every inherited setting with its value, the scope that supplied it and
  whether the project may change it.
* ``sections`` — the settings that are resources of their own (labels, members, webhooks …).

**A section is its own endpoint's answer, not a second implementation of it.** Each one
runs the routed view for that resource, with that view's authentication, permissions,
queryset and serializer, against the same caller. So a permission or a redaction added to
the webhook endpoint applies here on the same day, and nothing is served that the caller
could not already read there. A refusal becomes ``status: "withheld"``.

Sections are found by URL rather than imported, which also keeps this module below the
apps that own them (``webhooks`` is a layer above ``projects``).
"""

from __future__ import annotations

import copy
from typing import TYPE_CHECKING, Any

from django.db.models import TextChoices
from django.http import Http404, QueryDict
from django.urls import resolve, reverse
from drf_spectacular.types import OpenApiTypes
from drf_spectacular.utils import extend_schema_field
from rest_framework import serializers
from rest_framework.exceptions import (
    AuthenticationFailed,
    NotAuthenticated,
    NotFound,
    PermissionDenied,
    ValidationError,
)

from trueppm_api.apps.projects.settings_provenance import (
    INHERITED_SETTINGS,
    SettingLock,
    SettingSource,
    resolve_setting_lock,
    resolve_setting_source,
    resolve_surface_visibility_source,
)
from trueppm_api.core.bounded_list import TOTAL_COUNT_HEADER, TRUNCATED_HEADER

if TYPE_CHECKING:
    from rest_framework.request import Request

    from trueppm_api.apps.projects.models import Project

#: Section key → the last path segment of the endpoint that owns it.
SETTINGS_SECTIONS: dict[str, str] = {
    "labels": "labels",
    "custom_fields": "fields",
    "calendars": "calendars",
    "board_config": "board-config",
    "guardrail_policy": "guardrail-policy",
    "decisions_policy": "decisions-policy",
    "signal_privacy": "signal-privacy",
    "mention_groups": "mention-groups",
    "notification_preferences": "notification-preferences",
    "webhooks": "webhooks",
    "members": "members",
}

#: Project settings left out on purpose, so a reader comparing two environments is told
#: about them instead of finding out by omission. Each one is a credential or holds one.
NOT_COMPOSED: dict[str, str] = {
    "api_tokens": "api-tokens",
    "share_links": "share-links",
    "git_automation": "integrations/git-automation",
}

#: ``?sections=none`` reads the inherited settings alone.
NO_SECTIONS = "none"


class SectionStatus(TextChoices):
    """Whether a section's own endpoint answered this caller."""

    INCLUDED = "included", "Included"
    WITHHELD = "withheld", "Withheld"


_REFUSALS = (AuthenticationFailed, NotAuthenticated, PermissionDenied, NotFound, Http404)


class ResolvedSettingSerializer(serializers.Serializer[Any]):
    """One inherited setting."""

    value = extend_schema_field(OpenApiTypes.ANY)(serializers.JSONField)(
        allow_null=True, help_text="The value in force. Its type depends on the setting."
    )
    inherited_value = extend_schema_field(OpenApiTypes.ANY)(serializers.JSONField)(
        allow_null=True,
        help_text="What the project would get if its own value were cleared.",
    )
    source = serializers.ChoiceField(  # type: ignore[assignment]
        choices=SettingSource.choices,
        help_text=(
            "The scope that supplied `value`. `workspace` means the value stored on the "
            "workspace, which may never have been changed from its initial value. "
            "`default` means no scope stores one."
        ),
    )
    overridable = serializers.BooleanField(
        help_text=(
            "Whether a project value can change the outcome. About the setting, not the "
            "caller's role. For `mcp_enabled` a project may always refuse, but cannot "
            "allow what a wider scope refused, so this is false once one has."
        )
    )
    locked_by = serializers.ChoiceField(
        choices=SettingLock.choices,
        allow_null=True,
        help_text="Why `overridable` is false; null when it is true.",
    )
    has_consumer = serializers.BooleanField(
        help_text=(
            "False when nothing acts on the value: it is stored and returned, and at most "
            "displayed back. Do not read such a value as what users will see."
        )
    )


class ComposedSectionSerializer(serializers.Serializer[Any]):
    """One settings resource, exactly as its own endpoint returns it to this caller."""

    url = serializers.CharField(help_text="The endpoint this section was read from.")
    status = serializers.ChoiceField(
        choices=SectionStatus.choices,
        help_text="`withheld` when that endpoint refuses this caller.",
    )
    count = serializers.IntegerField(
        allow_null=True, help_text="Rows in the section; null when it is a single object."
    )
    truncated = serializers.BooleanField(
        help_text=(
            "True when `data` is not the whole list; `count` is the full number. A paginated "
            "`url` has further pages. `members` and `mention_groups` stop at a row ceiling."
        )
    )
    data = extend_schema_field(OpenApiTypes.ANY)(serializers.JSONField)(  # type: ignore[assignment]
        allow_null=True
    )


class NotComposedSerializer(serializers.Serializer[Any]):
    """A settings resource this read leaves out because it is or holds a credential."""

    key = serializers.CharField()
    url = serializers.CharField()


class ResolvedProjectSettingsSerializer(serializers.Serializer[Any]):
    """Response of ``GET /projects/{id}/settings/``."""

    project = serializers.UUIDField()
    program = serializers.UUIDField(allow_null=True)
    settings = serializers.DictField(
        child=ResolvedSettingSerializer(),
        help_text="Inherited settings by key. The set is open: expect new keys.",
    )
    sections = serializers.DictField(
        child=ComposedSectionSerializer(),
        help_text="Settings that are resources of their own. The set is open.",
    )
    not_composed = NotComposedSerializer(many=True)


def parse_sections(raw: str | None) -> list[str]:
    """The section keys a ``?sections=`` value asks for; every section when absent."""
    if raw is None:
        return list(SETTINGS_SECTIONS)
    if raw.strip() == NO_SECTIONS:
        return []
    wanted = {part.strip() for part in raw.split(",") if part.strip()}
    unknown = sorted(wanted - SETTINGS_SECTIONS.keys())
    if unknown or not wanted:
        raise ValidationError(
            {
                "sections": (
                    f"Unknown section(s): {', '.join(unknown) or '(empty)'}. Use "
                    f"'{NO_SECTIONS}' or any of: {', '.join(SETTINGS_SECTIONS)}."
                )
            }
        )
    return [key for key in SETTINGS_SECTIONS if key in wanted]


def compose_project_settings(
    request: Request, project: Project, sections: list[str]
) -> dict[str, Any]:
    """Build the ``ResolvedProjectSettingsSerializer`` payload for ``project``."""
    base = reverse("project-detail", kwargs={"pk": project.pk})
    integrations = f"{base.split('projects/')[0]}integrations/projects/{project.pk}/"
    return {
        "project": str(project.pk),
        "program": str(project.program_id) if project.program_id else None,
        "settings": _resolved_settings(request, project),
        "sections": {
            key: _read_section(request, f"{base}{SETTINGS_SECTIONS[key]}/") for key in sections
        },
        "not_composed": [
            {
                "key": key,
                "url": f"{integrations}{path.removeprefix('integrations/')}/"
                if path.startswith("integrations/")
                else f"{base}{path}/",
            }
            for key, path in NOT_COMPOSED.items()
        ],
    }


def _entry(
    value: Any,
    inherited: Any,
    source: str,
    *,
    locked_by: str | None = None,
    has_consumer: bool = True,
) -> dict[str, Any]:
    return {
        "value": value,
        "inherited_value": inherited,
        "source": source,
        "overridable": locked_by is None,
        "locked_by": locked_by,
        "has_consumer": has_consumer,
    }


def _resolved_settings(request: Request, project: Project) -> dict[str, Any]:
    """Every inherited setting, read through ``ProjectSerializer``'s own getters.

    Going through the serializer keeps ``value`` here identical to ``effective_<key>`` on
    the project record.
    """
    from trueppm_api.apps.projects.calendar_settings import resolve_inherited_base_calendar
    from trueppm_api.apps.projects.mcp_settings import _instance_enabled
    from trueppm_api.apps.projects.serializers import EffectiveCalendarSerializer, ProjectSerializer
    from trueppm_api.apps.projects.sharing_settings import public_sharing_instance_enabled
    from trueppm_api.apps.projects.surface_visibility import SURFACE_CONSUMERS

    record = ProjectSerializer(project, context={"request": request})
    workspace = record.settings_workspace()

    def inherited(key: str) -> Any:
        if key != "calendar":
            return getattr(record, f"get_inherited_{key}")(project)
        calendar = resolve_inherited_base_calendar(project, workspace=workspace)
        return None if calendar is None else EffectiveCalendarSerializer(calendar).data

    settings = {
        key: _entry(
            getattr(record, f"get_effective_{key}")(project),
            inherited(key),
            resolve_setting_source(project, key, workspace=workspace),
            locked_by=resolve_setting_lock(project, key, workspace=workspace),
            has_consumer=setting.has_consumer,
        )
        for key, setting in INHERITED_SETTINGS.items()
    }

    visible = record.get_effective_surface_visibility(project)
    fallback = record.get_inherited_surface_visibility(project)
    for surface, source in resolve_surface_visibility_source(project).items():
        settings[f"surface_visibility.{surface}"] = _entry(
            visible[surface], fallback[surface], source, has_consumer=SURFACE_CONSUMERS[surface]
        )

    # The operator's switches sit above every scope and are reported on their own, so
    # "the team said yes, the server says no" stays readable as two facts (ADR-0678).
    for key, enabled in (
        ("instance.mcp_enabled", _instance_enabled()),
        ("instance.public_sharing_enabled", public_sharing_instance_enabled()),
    ):
        settings[key] = _entry(
            enabled, enabled, SettingSource.INSTANCE.value, locked_by=SettingLock.INSTANCE.value
        )
    return settings


def _read_section(request: Request, url: str) -> dict[str, Any]:
    """Run the view routed at ``url`` as this caller and wrap its answer.

    ``view.initial()`` performs the view's own authentication, permission and throttle
    checks. Authentication is repeated, not carried over from the outer request, because
    some endpoints refuse an agent token in their authenticator and a caller already
    authenticated here would walk past that.

    ``dispatch()`` is not used: its exception handler marks the ``ATOMIC_REQUESTS``
    transaction for rollback, so the first withheld section would break every query after
    it. A throttled section is not a refusal of the content and propagates as a 429.
    """
    match = resolve(url)
    view_class = match.func.cls  # type: ignore[attr-defined]
    view = view_class(**getattr(match.func, "initkwargs", {}))
    actions: dict[str, str] | None = getattr(match.func, "actions", None)
    if actions:
        view.action_map = actions
        view.get = getattr(view, actions["get"])

    # The composed route's own query string must not reach the section as a filter.
    http_request = copy.copy(request._request)
    http_request.method = "GET"
    http_request.path = http_request.path_info = url
    http_request.GET = QueryDict("")
    http_request.META = {**http_request.META, "QUERY_STRING": ""}
    http_request.resolver_match = match

    view.setup(http_request, *match.args, **match.kwargs)
    section_request = view.initialize_request(http_request, *match.args, **match.kwargs)
    view.request = section_request
    try:
        view.initial(section_request, *match.args, **match.kwargs)
        response = view.get(section_request, *match.args, **match.kwargs)
        body = response.data
    except _REFUSALS:
        return {
            "url": url,
            "status": SectionStatus.WITHHELD.value,
            "count": None,
            "truncated": False,
            "data": None,
        }

    count: int | None = None
    truncated = False
    if isinstance(body, dict) and "results" in body and "next" in body:
        truncated = body["next"] is not None
        count = body.get("count")
        body = body["results"]
    elif response.has_header(TRUNCATED_HEADER):
        # A bare-array list says it was cut in its headers, not in its body.
        truncated = True
        count = int(response[TOTAL_COUNT_HEADER])
    if count is None and isinstance(body, list):
        count = len(body)
    return {
        "url": url,
        "status": SectionStatus.INCLUDED.value,
        "count": count,
        "truncated": truncated,
        "data": body,
    }
