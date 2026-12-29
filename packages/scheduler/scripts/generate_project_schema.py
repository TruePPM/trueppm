"""Generate the JSON Schema (draft 2020-12) for the project document (#4164).

The schema is derived by introspecting the dataclasses in
``trueppm_scheduler.models`` rather than hand-written, so a field added to
``Task``/``Calendar``/``Project`` reaches the schema through a regenerate, and a
model change without one fails the drift gate
(``tests/test_project_schema.py``, CI check ``scheduler:project-schema``).

Usage::

    python scripts/generate_project_schema.py           # rewrite the checked-in file
    python scripts/generate_project_schema.py --check   # exit 1 if it is stale

The output lives inside the package (``src/trueppm_scheduler/project.schema.json``)
so it ships in the wheel and the sdist.
"""

# ruff: noqa: E501  (the description table below is prose, one entry per property)
from __future__ import annotations

import argparse
import dataclasses
import datetime
import enum
import json
import sys
import types
import typing
from pathlib import Path
from typing import Any

from trueppm_scheduler import models

SCHEMA_PATH = (
    Path(__file__).resolve().parent.parent / "src" / "trueppm_scheduler" / "project.schema.json"
)

# Four-digit year other than 0000 (the engine refuses year zero), zero-padded month and day.
_DATE_PATTERN = r"^(?!0000-)\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$"

_DESCRIPTION = (
    "The TruePPM scheduler project document: the JSON accepted by "
    "trueppm_scheduler.Project.from_json and produced by Project.to_json. This schema "
    "checks SHAPE only: property names, JSON types, enum values, required keys and "
    "numeric ranges. It cannot express the semantic rules the engine enforces "
    "(dependency cycles, duplicate task ids, edges naming an unknown task, calendar "
    "consistency, span and duration caps, date ordering), so a document that "
    "validates here can still be refused by the engine. A pass is not a promise "
    "that the engine will accept the document. Durations, float and lag are numbers "
    "of seconds; dates are strict ISO-8601 YYYY-MM-DD strings."
)

# Constraints the type hints cannot carry. Keyed by (class name, field name).
_OVERRIDES: dict[tuple[str, str], dict[str, Any]] = {
    ("Task", "percent_complete"): {"minimum": 0, "maximum": 100},
    ("Calendar", "working_days"): {"minimum": 0, "maximum": 127},
    ("Project", "sprint_length_days"): {"minimum": 1},
}

# Per-property descriptions, keyed by (class name, field name). Every property must
# have one (tests/test_project_schema.py), and a duration, lag or float names its unit:
# JSON carries a timedelta as a number of SECONDS, so 20 days is 1728000, not 20.
_DESCRIPTIONS: dict[tuple[str, str], str] = {
    ("DateRange", "start"): "First day of the range, inclusive (YYYY-MM-DD).",
    (
        "DateRange",
        "end",
    ): "Last day of the range, inclusive (YYYY-MM-DD); the same as start for one day.",
    ("Task", "id"): "Task identifier, a string unique within the project.",
    ("Task", "name"): "Display name.",
    ("Task", "duration"): (
        "Work estimate in SECONDS, and a whole number of days: 20 days is 1728000 "
        "(20 x 86400), and 20 is 20 seconds, which the engine refuses. Counted in "
        "working days of the task's calendar. 0 makes the task a milestone."
    ),
    ("Task", "planned_start"): "Start-no-earlier-than date; null means unconstrained.",
    (
        "Task",
        "planned_finish",
    ): "Reserved: accepted and round-tripped, but the engine does not use it.",
    (
        "Task",
        "early_start",
    ): "Computed by schedule(); an input value is ignored and overwritten. Start of the remaining work.",
    (
        "Task",
        "early_finish",
    ): "Computed by schedule(); an input value is ignored and overwritten. Earliest finish.",
    (
        "Task",
        "late_start",
    ): "Computed by schedule(); an input value is ignored and overwritten. Latest start that does not delay the project finish or miss a deadline.",
    (
        "Task",
        "late_finish",
    ): "Computed by schedule(); an input value is ignored and overwritten. Latest finish that does not delay the project finish or miss a deadline.",
    (
        "Task",
        "total_float",
    ): "Computed by schedule(), in SECONDS (a whole number of days times 86400). How long the task can slip without delaying the project finish or missing a deadline; negative when a deadline cannot be met.",
    (
        "Task",
        "free_float",
    ): "Computed by schedule(), in SECONDS (a whole number of days times 86400). How long the task can slip without delaying any successor.",
    (
        "Task",
        "is_critical",
    ): "Computed by schedule(): true when the task has no total float and is not complete. An input value is overwritten.",
    (
        "Task",
        "percent_complete",
    ): "Progress from 0 to 100; only the remaining share of the duration is scheduled, forward from the project status_date.",
    ("Task", "actual_start"): "Recorded start date, or null if work has not begun.",
    (
        "Task",
        "actual_finish",
    ): "Recorded finish date. When set the task is complete and pinned to its recorded dates.",
    (
        "Task",
        "optimistic_duration",
    ): "Three-point (PERT) optimistic estimate for Monte Carlo, in SECONDS (a whole number of days times 86400); null if not estimated. Set all three estimates or none.",
    (
        "Task",
        "most_likely_duration",
    ): "Three-point (PERT) most-likely estimate for Monte Carlo, in SECONDS (a whole number of days times 86400); null if not estimated.",
    (
        "Task",
        "pessimistic_duration",
    ): "Three-point (PERT) pessimistic estimate for Monte Carlo, in SECONDS (a whole number of days times 86400); null if not estimated.",
    (
        "Task",
        "delivery_mode",
    ): "scrum samples the task from the project's velocity history using story_points in Monte Carlo; null or waterfall uses the three-point estimate or the fixed duration.",
    ("Task", "story_points"): "Story points for a SCRUM task, or null.",
    (
        "Task",
        "calendar_id",
    ): "Key into the project's calendars registry for this task's own working week; null uses the project calendar.",
    (
        "Task",
        "scheduled_start",
    ): "Computed by schedule(); an input value is overwritten. Start of the task's whole span, including work already done.",
    (
        "Task",
        "milestone_at_day_end",
    ): "Computed by schedule(): for a zero-duration milestone, true when it sits at the end of the day it is shown on. An input value is overwritten.",
    (
        "Task",
        "live_day_end_on",
    ): "Input for a completed milestone: the day the previous run showed it on with milestone_at_day_end true, or null.",
    (
        "Task",
        "zero_remaining",
    ): "Input: true says an open task has no remaining work although duration and percent_complete describe work done.",
    (
        "Task",
        "live_link_on",
    ): "Input for a completed milestone: the milestone_link_on the previous run returned, or null.",
    (
        "Task",
        "milestone_link_on",
    ): "Computed by schedule(): the date a milestone's successors' links measure from. An input value is overwritten.",
    (
        "Task",
        "live_link_at_day_end",
    ): "Input for a completed milestone, read with live_link_on: the milestone_link_at_day_end the previous run returned.",
    (
        "Task",
        "milestone_link_at_day_end",
    ): "Computed by schedule(): true when milestone_link_on is read as the end of the day before it, false when it is the start of its own day. An input value is overwritten.",
    (
        "Task",
        "summary_at_day_end",
    ): "Computed by roll_up_summary() on the summary row it returns: true when early_finish is the end of that day, false when it is the start of it; null on every other row. schedule() overwrites an input value with null.",
    ("Dependency", "predecessor_id"): "Id of the task that constrains the successor.",
    ("Dependency", "successor_id"): "Id of the task being constrained.",
    ("Dependency", "dep_type"): "Link type FS (finish-to-start, the default), SS, FF or SF.",
    ("Dependency", "lag"): (
        "Offset in SECONDS, and a whole number of days: 2 days is 172800. Negative is a "
        "lead. Counted in CALENDAR days, then snapped forward to the successor's next working day."
    ),
    (
        "Calendar",
        "working_days",
    ): "Bitmask of working weekdays: bit 0 Monday through bit 6 Sunday; 31 (0b0011111) is Monday to Friday, 127 every day.",
    (
        "Calendar",
        "exceptions",
    ): "Non-working date ranges (holidays, shutdowns), inclusive on both ends.",
    (
        "Calendar",
        "hours_per_day",
    ): "Reserved: round-trips but changes no date; the engine schedules in whole days.",
    ("Calendar", "timezone"): "Reserved: round-trips but changes no date.",
    ("Project", "id"): "Project identifier.",
    ("Project", "name"): "Display name.",
    (
        "Project",
        "start_date",
    ): "Date the schedule is anchored to when there is no status_date (YYYY-MM-DD).",
    ("Project", "tasks"): "The tasks to schedule. Each duration is in SECONDS: 20 days is 1728000.",
    ("Project", "dependencies"): "Precedence links between tasks. Each lag is in SECONDS.",
    (
        "Project",
        "calendar",
    ): "The project-wide working calendar; the default is Monday to Friday with no holidays.",
    (
        "Project",
        "velocity_samples",
    ): "The team's completed story points for each closed sprint, sampled by SCRUM tasks in Monte Carlo; null for none.",
    (
        "Project",
        "sprint_length_days",
    ): "Sprint length in WORKING days of the project calendar (10 is two weeks on Monday to Friday). Required for velocity forecasting.",
    (
        "Project",
        "status_date",
    ): "Data date: the as-of date for progress. Remaining work is scheduled no earlier than this; null schedules from start_date.",
    (
        "Project",
        "calendars",
    ): "Registry of calendar id to calendar that tasks opt into through calendar_id.",
    (
        "Project",
        "children_map",
    ): "Optional WBS: summary task id to the ids of its direct children. Summary rows stay in tasks; the engine schedules the leaves.",
}

# The one document key that is not a dataclass field: the reader checks it and drops it.
_FORMAT_VERSION = {
    "const": models.PROJECT_FORMAT_VERSION,
    "description": (
        "Optional version of this document format, written as the integer 1, not 1.0; "
        "absent means 1, the only version. "
        "The engine refuses any other value, and to_json() does not write it."
    ),
}


def _date_schema() -> dict[str, Any]:
    return {"type": "string", "pattern": _DATE_PATTERN}


def _type_schema(hint: Any) -> dict[str, Any]:
    """Map one resolved type hint to its JSON Schema fragment."""
    origin = typing.get_origin(hint)
    args = typing.get_args(hint)
    if origin in (typing.Union, types.UnionType):
        non_null = [a for a in args if a is not type(None)]
        parts = [_type_schema(a) for a in non_null]
        if len(non_null) != len(args):
            parts.append({"type": "null"})
        return parts[0] if len(parts) == 1 else {"anyOf": parts}
    if origin in (list, typing.Sequence) or (
        origin is not None and getattr(origin, "__name__", "") == "Sequence"
    ):
        return {"type": "array", "items": _type_schema(args[0])}
    if origin is dict:
        return {"type": "object", "additionalProperties": _type_schema(args[1])}
    if hint is bool:
        return {"type": "boolean"}
    if hint is int:
        return {"type": "integer"}
    if hint is float:
        return {"type": "number"}
    if hint is str:
        return {"type": "string"}
    if hint is datetime.date:
        return _date_schema()
    if hint is datetime.timedelta:
        return {"type": "number", "description": "Seconds."}
    if isinstance(hint, type) and issubclass(hint, enum.Enum):
        return {"enum": [m.value for m in hint]}
    if dataclasses.is_dataclass(hint):
        return {"$ref": f"#/$defs/{hint.__name__}"}
    msg = f"no JSON Schema mapping for type hint {hint!r}"
    raise TypeError(msg)


def _class_schema(cls: type) -> dict[str, Any]:
    hints = typing.get_type_hints(cls)
    properties: dict[str, Any] = {}
    required: list[str] = []
    for f in dataclasses.fields(cls):
        if f.name.startswith("_") or not f.init:
            continue
        prop = _type_schema(hints[f.name])
        prop.update(_OVERRIDES.get((cls.__name__, f.name), {}))
        prop["description"] = _DESCRIPTIONS[(cls.__name__, f.name)]
        properties[f.name] = prop
        if f.default is dataclasses.MISSING and f.default_factory is dataclasses.MISSING:
            required.append(f.name)
    schema: dict[str, Any] = {"type": "object", "properties": properties}
    if required:
        schema["required"] = required
    # Every object refuses an unknown key, as from_dict does (#5029).
    schema["additionalProperties"] = False
    return schema


def build_schema() -> dict[str, Any]:
    """Return the project-document schema as a dict (deterministic key order)."""
    defs = {
        cls.__name__: _class_schema(cls)
        for cls in (models.DateRange, models.Task, models.Dependency, models.Calendar)
    }
    project = _class_schema(models.Project)
    project["properties"]["format_version"] = _FORMAT_VERSION
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "TruePPM scheduler project document",
        "description": _DESCRIPTION,
        **project,
        "$defs": defs,
    }


def render() -> str:
    """Return the schema as the exact text stored in the repository."""
    return json.dumps(build_schema(), indent=2) + "\n"


def main(argv: list[str] | None = None) -> int:
    """Rewrite the checked-in schema, or with ``--check`` verify it is current."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail if the file is stale")
    args = parser.parse_args(argv)
    text = render()
    if args.check:
        current = SCHEMA_PATH.read_text() if SCHEMA_PATH.is_file() else ""
        if current != text:
            print(
                f"{SCHEMA_PATH} is stale: run "
                "`python packages/scheduler/scripts/generate_project_schema.py` and commit it.",
                file=sys.stderr,
            )
            return 1
        print("project.schema.json is current")
        return 0
    SCHEMA_PATH.write_text(text)
    print(f"wrote {SCHEMA_PATH}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
