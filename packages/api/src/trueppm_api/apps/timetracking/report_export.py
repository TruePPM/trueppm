"""CSV for a reviewer: their reports' weeks, and one submitted week (ADR-1810 §8).

Rendering only. What a reviewer may see is decided before the rows get here, by
``report_weeks`` and ``changes.reviewer_week_changes``. Every cell goes through the formula
guard: a display name, a project, a task or a note is text somebody typed.
"""

from __future__ import annotations

import csv
import io
from collections.abc import Iterable, Mapping, Sequence
from typing import Any

from trueppm_api.apps.projects.risk_export import csv_cell
from trueppm_api.apps.timetracking.report_weeks import (
    KIND_EXTERNAL_UNMATCHED,
    KIND_NON_PROJECT,
    KIND_OTHER_PROJECTS,
    ReportWeek,
)
from trueppm_api.apps.workspace.serializers import display_name_for

WEEKS_HEADERS = (
    "person",
    "username",
    "week_start",
    "status",
    "project",
    "planned_hours",
    "logged_hours",
    "jira_hours",
    "may_double_count",
)

WEEK_HEADERS = (
    "record",
    "change",
    "date",
    "project",
    "task",
    "category",
    "minutes",
    "note",
    "previous_date",
    "previous_category",
    "previous_minutes",
    "previous_note",
    "changed_at",
    "written_by",
)

OTHER_PROJECTS = "Other projects"
NO_PROJECT = "No project"
NO_TASK_IN_JIRA = "Jira, no matching task"

_LABELS = {
    KIND_OTHER_PROJECTS: OTHER_PROJECTS,
    KIND_NON_PROJECT: NO_PROJECT,
    KIND_EXTERNAL_UNMATCHED: NO_TASK_IN_JIRA,
}


def _render(headers: Sequence[str], rows: Iterable[Sequence[Any]]) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\r\n")
    writer.writerow(headers)
    writer.writerows([csv_cell(value) for value in row] for row in rows)
    return buf.getvalue()


def _hours(minutes: int | None) -> str:
    return "" if minutes is None else f"{minutes / 60:.2f}"


def weeks_csv(weeks: Iterable[ReportWeek]) -> str:
    """One row per person, week and project.

    A draft is one row with its status and no figures. A submitted week with nothing
    planned or logged also keeps one row, so that every week asked for is accounted for.
    """
    rows: list[Sequence[Any]] = []
    for week in weeks:
        user = week.user
        who = (
            display_name_for(user.first_name, user.last_name, user.username),
            user.username,
            week.week_start.isoformat(),
            week.status,
        )
        if week.submission is None:
            rows.append((*who, "", "", "", "", ""))
        elif not week.lines:
            rows.append((*who, "", _hours(week.planned_minutes), _hours(0), _hours(0), "no"))
        for line in week.lines:
            rows.append(
                (
                    *who,
                    _LABELS.get(line.kind, line.name),
                    _hours(line.planned_minutes),
                    _hours(line.logged_minutes),
                    _hours(line.external_minutes),
                    "yes" if line.may_double_count else "no",
                )
            )
    return _render(WEEKS_HEADERS, rows)


def _place(row: Mapping[str, Any]) -> tuple[Any, Any]:
    """The project and task cells of an entry or a change."""
    if row["restricted"]:
        return OTHER_PROJECTS, ""
    if row["task"] is None:
        return NO_PROJECT, ""
    return row["project_name"], row["task_name"]


def _external_place(row: Mapping[str, Any]) -> tuple[Any, Any]:
    """The project and task cells of Jira time: the project stays when its task is gone."""
    if row["restricted"]:
        return OTHER_PROJECTS, ""
    if row["project"] is None:
        return NO_TASK_IN_JIRA, ""
    return row["project_name"], row["task_name"]


def _change_word(change: Mapping[str, Any]) -> str:
    return f"moved_{change['moved']}" if change["moved"] else str(change["kind"])


def week_csv(payload: Mapping[str, Any]) -> str:
    """One submitted week: its entries, its Jira time, then the changes its reviewer may see."""
    rows: list[Sequence[Any]] = [
        (
            "entry",
            "",
            entry["entry_date"],
            *_place(entry),
            entry["category"],
            entry["minutes"],
            entry["note"],
            *([""] * 6),
        )
        for entry in payload["entries"]
    ]
    for item in payload["external_time"]:
        rows.append(
            (
                item["source"],
                "",
                item["entry_date"],
                *_external_place(item),
                "task",
                item["minutes"],
                *([""] * 7),
            )
        )
    nothing = {"entry_date": "", "category": "", "minutes": "", "note": ""}
    for change in payload["changes_after_submit"]:
        new, old = change["new"] or nothing, change["old"] or nothing
        rows.append(
            (
                "change",
                _change_word(change),
                new["entry_date"],
                *_place(change),
                new["category"],
                new["minutes"],
                new["note"],
                old["entry_date"],
                old["category"],
                old["minutes"],
                old["note"],
                change["at"],
                change["written_by"],
            )
        )
    return _render(WEEK_HEADERS, rows)
