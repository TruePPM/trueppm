"""Who last set a methodology, and when (ADR-1721, #3297, #3430).

One narrow fact per object: the last change to one field. It is not a history read. It
takes no filter, returns no list, and names no other object, which is what keeps it on the
OSS side of the line the Enterprise audit trail sits behind.

Three outcomes, and the response keeps them apart:

- ``set_at`` is a time: the methodology was set then, by a change or by a person naming
  the value already in place (:class:`~.models.MethodologyStampedModel`).
- ``set_at`` is ``null``: nobody has set it since the object was created.
- ``set_at`` is **absent**: the server does not know. A client must not read this as
  "never", so the key is left out rather than sent as ``null``.
"""

from __future__ import annotations

from typing import Any

from rest_framework import serializers
from rest_framework.request import Request


class MethodologyProvenanceSerializer(serializers.Serializer[Any]):
    """When one object's methodology was last set. See the module docstring.

    Declares the response shape only. Do not render a payload through it: DRF turns a
    missing ``allow_null`` key into ``null``, which would send "never" for "unknown".
    """

    created_at = serializers.DateTimeField(
        required=False,
        help_text=(
            "When the project or program was created. Absent for the workspace, and for a "
            "project older than the record of it."
        ),
    )
    set_at = serializers.DateTimeField(
        required=False,
        allow_null=True,
        help_text=(
            "When the methodology was last set: changed, or first chosen at its current "
            "value. `null` means nobody has set it. "
            "Absent means the server does not know; do not read that as never."
        ),
    )
    set_by = serializers.CharField(
        required=False,
        allow_null=True,
        help_text=(
            "Who set it, as named at the time. `null` when the caller may not "
            "change the methodology here, when the caller is an API token, or when no "
            "signed-in person set it (an API token, an import or a system "
            "write). Absent with `set_at`."
        ),
    )


def may_see_methodology_actor(request: Request, *, role: int | None, floor: int) -> bool:
    """Whether the caller may see the name: only someone who may write the field.

    ``role`` is the caller's role on the object and ``floor`` the role its methodology
    write needs. A closed program or a workspace policy lock does not hide the name: the
    person deciding whether to lift the lock is who needs it. No API token gets it, its
    owner's included, matching the workspace area switches (ADR-1460).
    """
    from trueppm_api.apps.projects.models import ApiToken

    if isinstance(request.auth, ApiToken):
        return False
    return role is not None and role >= floor


def object_provenance(obj: Any, *, show_actor: bool) -> dict[str, Any]:
    """The provenance payload for a ``Project`` or ``Program``."""
    payload: dict[str, Any] = {}
    if obj.created_at is not None:
        payload["created_at"] = obj.created_at
    if obj.methodology_set_at is None and obj.methodology_origin_unknown:
        return payload
    payload["set_at"] = obj.methodology_set_at
    payload["set_by"] = (obj.methodology_set_by_label or None) if show_actor else None
    return payload
