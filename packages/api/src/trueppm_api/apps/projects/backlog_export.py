"""Product backlog CSV (#1102): the whole backlog in priority order.

A report for a person to hand on, not an interchange file, so the definition-of-ready
column carries its display label. The dialect and the formula-injection guard are the
risk register's (:mod:`risk_export`): RFC 4180, CRLF, UTF-8 with no BOM.

Rows are the grooming view's stories (BACKLOG, no sprint, not an epic or a phase) in
the grooming view's order, so ``Rank`` is the position the backlog page shows.
"""

from __future__ import annotations

import csv
import io
from typing import Any

from trueppm_api.apps.projects.risk_export import csv_cell

HEADERS = ("Rank", "ID", "Story", "Score", "Points", "Definition of ready")


def product_backlog_csv(stories: Any, project: Any) -> str:
    """Render ``stories`` (already filtered and ordered) as the backlog CSV.

    One query for any number of stories: no relation is read per row, and the
    project code for the qualified id comes from ``project``.
    """
    from trueppm_api.apps.projects.models import format_qualified_ref, format_short_id_display
    from trueppm_api.apps.projects.product_backlog_services import compute_score

    model = project.prioritization_model
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\r\n")
    writer.writerow(HEADERS)
    for rank, story in enumerate(stories.iterator(chunk_size=1000), start=1):
        ref = format_qualified_ref(project.code, format_short_id_display(story.short_id, "T"))
        score = compute_score(story, model)
        writer.writerow(
            [
                csv_cell(value)
                for value in (
                    rank,
                    ref,
                    story.name,
                    None if score is None else round(score, 2),
                    story.story_points,
                    story.get_dor_display() if story.dor else "",
                )
            ]
        )
    return buf.getvalue()
