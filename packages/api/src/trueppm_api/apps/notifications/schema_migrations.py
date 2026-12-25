"""``project_notification_matrix`` surface registration (ADR-0086 / ADR-0204, #1916).

Registers ``ProjectNotificationPreference.matrix`` against the generic
forward-migration registry defined in ``projects.schema_migrations`` — the
same registry ``BoardSavedView.config`` uses (#645). The registry primitives
stay app-agnostic in the ``projects`` app (per ADR-0204's note that a
cross-app surface registers against them with one call); this module owns
only the notifications-specific surface key, current version, and transform,
importing the generic ``register_surface`` / ``register_migration`` /
``migrate_payload`` functions rather than duplicating them.

Importing this module (done once, from ``notifications.serializers``) runs
the ``register_surface`` / ``register_migration`` calls at the bottom as a
side effect — mirroring how importing ``projects.schema_migrations`` registers
``board_saved_view``.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from trueppm_api.apps.projects.schema_migrations import (
    register_migration,
    register_surface,
)

from .models import PROJECT_NOTIFICATION_DEFAULT_MATRIX

# Surface key — shared constant (mirror ``SURFACE_*`` in the web registry).
SURFACE_PROJECT_NOTIFICATION_MATRIX = "project_notification_matrix"


def _project_notification_matrix_v0_to_v1(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Backfill any event type / channel missing from a pre-convention matrix.

    A version-0 payload predates ``schema_version`` and may be missing rows or
    cells that were added to ``PROJECT_NOTIFICATION_DEFAULT_MATRIX`` after the
    row was first written. Fill any absent ``(event_type, channel)`` cell with
    its documented default; keep every existing value (including any extra
    keys — dispatch and the view-layer overlay already treat unknown keys as
    inert, and the write-side ``_ProjectNotificationMatrixField`` validator
    drops them on the next save).
    """
    upgraded: dict[str, dict[str, Any]] = {
        evt: dict(chans) for evt, chans in payload.items() if isinstance(chans, dict)
    }
    for event_type, default_row in PROJECT_NOTIFICATION_DEFAULT_MATRIX.items():
        row = upgraded.setdefault(event_type, {})
        for channel, default in default_row.items():
            row.setdefault(channel, default)
    return upgraded


#: The ``task_assigned`` row as #3016 defaults it — a frozen snapshot, deliberately not
#: read from ``PROJECT_NOTIFICATION_DEFAULT_MATRIX``: a transform must keep producing
#: what it produced when it shipped, whatever the live default later becomes.
_V2_TASK_ASSIGNED_ROW: dict[str, bool] = {
    "in_app": True,
    "email": True,
    "slack": False,
    "mobile_push": False,
}


def _project_notification_matrix_v1_to_v2(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Reset a ``task_assigned`` row that is still the #2904 all-off seed (#3016).

    Between #2904 and #3016 every new row materialized ``task_assigned`` OFF on every
    channel while nothing read it, and the settings page said toggling it did
    nothing. #3016 made the matrix a suppress-only gate on the ``task.assigned``
    fan-out, so those seeded OFFs would silently stop assignment notices a member
    was receiving. A row that is OFF on every channel cannot be told apart from the
    seed, so it takes the #3016 default; a row with any channel ON is a choice that
    was made and is kept. Everything else passes through unchanged.

    The cost is a real choice lost: before #2904 the row defaulted ON and the page
    did not say it had no effect, so a member who turned every channel off then meant
    it. Nothing stored separates that row from the seed. Restoring notices to a few
    who opted out is visible and takes one click to undo; silencing everyone seeded
    OFF would be invisible, so the reset favors the first error.

    A row written after #3016 is stamped version 2 by the PATCH handler, so a
    deliberate all-off made once the toggle has an effect is never reset.
    """
    upgraded: dict[str, Any] = {
        evt: dict(chans) if isinstance(chans, dict) else chans for evt, chans in payload.items()
    }
    row = upgraded.get("task_assigned")
    if isinstance(row, dict) and row and not any(value is True for value in row.values()):
        upgraded["task_assigned"] = {**row, **_V2_TASK_ASSIGNED_ROW}
    return upgraded


register_surface(SURFACE_PROJECT_NOTIFICATION_MATRIX, current_version=2)
register_migration(SURFACE_PROJECT_NOTIFICATION_MATRIX, 0, _project_notification_matrix_v0_to_v1)
register_migration(SURFACE_PROJECT_NOTIFICATION_MATRIX, 1, _project_notification_matrix_v1_to_v2)
