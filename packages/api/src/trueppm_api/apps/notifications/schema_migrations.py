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
    """Read a 0.4 ``task_assigned`` row as the member would have meant it (#3016).

    Between #2904 and #3016 every new row materialized ``task_assigned`` OFF on every
    channel while nothing read it, and the settings page said toggling it did
    nothing. #3016 made the matrix a suppress-only gate on the ``task.assigned``
    fan-out, and the fan-out writes no inbox row, and so no email, for a recipient
    whose in-app cell is off. Two shapes of v1 row would therefore stop assignment
    notices a member receives today:

    * Off on every channel. It cannot be told apart from the seed, so it takes the
      full #3016 default.
    * In-app off with another channel on, typically Email: the seed, then the member
      switched on one channel. Nothing read that cell, so they never saw it matter.
      The channels they chose stay as they left them, and in-app is switched on,
      because leaving it off would drop the inbox row and the email with it.

    A row with in-app on is a choice that was made and is kept. Everything else passes
    through unchanged.

    The cost is a real choice lost: before #2904 the row defaulted ON and the page
    did not say it had no effect, so a member who turned in-app off then meant it.
    Nothing stored separates that row from the seed. Restoring notices to a few who
    opted out is visible and takes one click to undo; silencing everyone seeded OFF
    would be invisible, so the upgrade favors the first error.

    A row written after #3016 is stamped version 2 by the PATCH handler, so a
    deliberate in-app off made once the toggle has an effect is never reset.
    """
    upgraded: dict[str, Any] = {
        evt: dict(chans) if isinstance(chans, dict) else chans for evt, chans in payload.items()
    }
    row = upgraded.get("task_assigned")
    if isinstance(row, dict) and row:
        if not any(value is True for value in row.values()):
            upgraded["task_assigned"] = {**row, **_V2_TASK_ASSIGNED_ROW}
        elif row.get("in_app") is not True:
            upgraded["task_assigned"] = {**row, "in_app": True}
    return upgraded


#: What #522 seeded for the three rows #3016 later wired as opt-in, a frozen snapshot.
#: Every row created before #2904 stores exactly these cells.
_PRE_2904_OPT_IN_SEEDS: dict[str, dict[str, bool]] = {
    "risk_created": {"in_app": True, "email": True, "slack": True, "mobile_push": True},
    "sprint_start": {"in_app": True, "email": True, "slack": True, "mobile_push": False},
    "sprint_end": {"in_app": True, "email": True, "slack": True, "mobile_push": False},
}


def _project_notification_matrix_v2_to_v3(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Read an untouched 0.2 or 0.3 risk or sprint seed as off (#3016).

    These rows are opt-in. A matrix created before #2904 was seeded with them on while
    nothing read them, so wiring the events would start sending project-wide notices to
    members who never chose any. A row that still equals its seed exactly is read as
    off on every channel. A row that differs in any cell was edited by the member and
    is kept, as is every row seeded since #2904, which is already off.

    The cost: a member who left the seed alone because they wanted it, or who set
    exactly those cells by hand, has to turn the row on once.
    """
    upgraded: dict[str, Any] = {
        evt: dict(chans) if isinstance(chans, dict) else chans for evt, chans in payload.items()
    }
    for event_type, seed in _PRE_2904_OPT_IN_SEEDS.items():
        if upgraded.get(event_type) == seed:
            upgraded[event_type] = dict.fromkeys(seed, False)
    return upgraded


#: What #522 seeded for the four rows #3016 wired last, a frozen snapshot.
_PRE_2904_LAST_SEEDS: dict[str, dict[str, bool]] = {
    "task_overdue": {"in_app": True, "email": True, "slack": True, "mobile_push": True},
    "status_change": {"in_app": True, "email": False, "slack": False, "mobile_push": False},
    "budget_alert": {"in_app": True, "email": True, "slack": True, "mobile_push": True},
    "milestone_reached": {"in_app": True, "email": True, "slack": True, "mobile_push": False},
}


def _project_notification_matrix_v3_to_v4(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Read an untouched old seed of the last four rows as off (#3016).

    The same rule, and the same cost, as v2 to v3: wiring an event must not send
    notices to a member who never chose them.
    """
    upgraded: dict[str, Any] = {
        evt: dict(chans) if isinstance(chans, dict) else chans for evt, chans in payload.items()
    }
    for event_type, seed in _PRE_2904_LAST_SEEDS.items():
        if upgraded.get(event_type) == seed:
            upgraded[event_type] = dict.fromkeys(seed, False)
    return upgraded


register_surface(SURFACE_PROJECT_NOTIFICATION_MATRIX, current_version=4)
register_migration(SURFACE_PROJECT_NOTIFICATION_MATRIX, 0, _project_notification_matrix_v0_to_v1)
register_migration(SURFACE_PROJECT_NOTIFICATION_MATRIX, 1, _project_notification_matrix_v1_to_v2)
register_migration(SURFACE_PROJECT_NOTIFICATION_MATRIX, 2, _project_notification_matrix_v2_to_v3)
register_migration(SURFACE_PROJECT_NOTIFICATION_MATRIX, 3, _project_notification_matrix_v3_to_v4)
