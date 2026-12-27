"""FROZEN three-point estimates that migration 0216 adds to the starter templates (#4816).

The starters ``projects.0145`` seeded carry single durations, so their preview had a
planned finish and no P80. This module is migration 0216's private copy of the change,
for the reason ``backfill_bundled_templates`` is 0145's: a later edit to the live
``bundled_templates.py`` must not change what an applied migration writes.

Only a starter the workspace left exactly as shipped is refreshed. One that was retired,
unpublished, replaced by a newer version, or whose document differs is left alone.
"""

from __future__ import annotations

import copy
from typing import Any

from django.utils import timezone

from trueppm_api.apps.projects.backfill_bundled_templates import (
    BUNDLED_TEMPLATES,
    HYBRID_RELEASE,
    SCRUM_TEAM,
    STAGE_GATE,
)

CARRIES = "three_point_estimates"

#: ``{template name: {node ref: (optimistic, pessimistic)}}``, in working days. Most
#: likely is the node's planned duration, so no CPM date changes.
ESTIMATES: dict[str, dict[str, tuple[int, int]]] = {
    SCRUM_TEAM: {
        "dsc-1": (2, 5),
        "dsc-2": (3, 7),
        "dsc-3": (2, 5),
        "s1-1": (4, 9),
        "s1-2": (2, 5),
        "s1-3": (1, 2),
        "s2-1": (5, 11),
        "s2-2": (2, 6),
        "s2-3": (1, 2),
    },
    STAGE_GATE: {
        "ini-1": (4, 8),
        "ini-2": (4, 9),
        "pln-1": (5, 11),
        "pln-2": (6, 13),
        "exe-1": (20, 40),
        "exe-2": (12, 26),
        "ver-1": (8, 18),
        "ver-2": (4, 8),
        "clo-1": (5, 9),
        "clo-2": (3, 6),
    },
    HYBRID_RELEASE: {
        "pre-1": (4, 9),
        "pre-2": (4, 8),
        "bld-1": (9, 14),
        "bld-2": (9, 14),
        "bld-3": (9, 14),
        "val-1": (6, 13),
        "val-2": (9, 20),
        "rel-1": (4, 8),
        "rel-2": (2, 5),
    },
}


def with_estimates(name: str, structure: dict[str, Any]) -> dict[str, Any]:
    """A copy of the shipped ``structure`` with ``name``'s three-point estimates."""
    refreshed = copy.deepcopy(structure)
    for node in refreshed["tasks"]:
        estimate = ESTIMATES[name].get(node["ref"])
        if estimate:
            node["optimistic_duration"], node["pessimistic_duration"] = estimate
            node["most_likely_duration"] = node["duration"]
    carries = refreshed["carries"]
    carries.insert(carries.index("delivery_modes") + 1, CARRIES)
    return refreshed


def refresh_bundled_templates(template_model: Any) -> None:
    """Give each untouched shipped starter its estimates.

    A starter nobody has applied is rewritten in place. One that a project came from is
    not: the application records which version it adopted, so the estimates arrive as
    the next version (ADR-0789), and the gallery offers that one.
    """
    for name, description, build in BUNDLED_TEMPLATES:
        shipped = build()
        rows = template_model.objects.filter(
            name=name,
            source_kind="community",
            program__isnull=True,
            version=1,
            is_published=True,
            retired_at__isnull=True,
            superseded_by__isnull=True,
        )
        for row in rows:
            if row.structure != shipped:
                continue
            structure = with_estimates(name, shipped)
            if not row.applications.exists():
                row.structure = structure
                row.carries = structure["carries"]
                row.updated_at = timezone.now()
                row.save(update_fields=["structure", "carries", "updated_at"])
                continue
            template_model.objects.create(
                name=name,
                description=description,
                source_kind="community",
                structure=structure,
                carries=structure["carries"],
                is_published=True,
                version=2,
                supersedes=row,
            )
