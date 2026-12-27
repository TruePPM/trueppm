"""Assertion-hardening tests for models helpers (#2330 — mutation survivors).

Mutation testing (#2282) left survivors in three small models helpers whose
*messages* and *element handling* were executed but unasserted:

* ``_parse_timedelta`` — the sub-microsecond quantization guard (#1862) raised
  the right error, but no test read the message, so mutating it to ``None`` or
  changing its case went unnoticed.
* ``_reject_duplicate_keys`` — same, for the duplicate-key rejection message.
* ``_serialize`` — the list branch recursed over each element, but no test
  asserted the *elements* survive serialization (a mutant serializing ``None``
  in their place passed).

mutmut 3.8.0 began mutating methods of ``@dataclass`` classes, which every model
here is (#3720). That exposed the same executed-but-unasserted shape across the
whole (de)serialization surface: defaults, field labels in error messages, the
``working_days`` bounds, the duplicate-key hook on ``from_json``, and the
exception-interval cache. The second half of this file pins those.
"""

from __future__ import annotations

import dataclasses
import json
import re
import typing
from datetime import date, timedelta
from typing import Optional

import pytest

from trueppm_scheduler import (
    Calendar,
    DateRange,
    Dependency,
    DependencyType,
    InvalidScheduleInput,
    Project,
    Task,
    schedule,
)
from trueppm_scheduler.calendar import next_working_day
from trueppm_scheduler.models import (
    _children_map_shape_error,
    _count,
    _date_repr,
    _error_text,
    _parse_timedelta,
    _reject_duplicate_keys,
    _require_str,
    _serialize,
    _short_list,
    _short_repr,
    _summary_repr,
)


def test_parse_timedelta_sub_microsecond_message_is_specific() -> None:
    # 86400 s + 100 ns: sub-µs fraction is quantized away by timedelta, so the
    # guard must reject it (and the message names *why* — both sentences).
    with pytest.raises(ValueError) as exc:
        _parse_timedelta(86400.0000001, "lag")
    msg = str(exc.value)
    assert "sub-microsecond precision that would be" in msg
    assert "silently quantized; the Rust engine rejects it" in msg
    assert "XX" not in msg  # not mangled with mutmut's sentinel wrapping


def test_parse_timedelta_accepts_exact_whole_day() -> None:
    # A clean whole-day value round-trips and must NOT be over-rejected (#1818).
    assert _parse_timedelta(86400.0, "duration") == timedelta(days=1)


def test_reject_duplicate_keys_message_names_the_key() -> None:
    with pytest.raises(ValueError) as exc:
        _reject_duplicate_keys([("duration", 1), ("duration", 2)])
    assert "Duplicate JSON key 'duration' is not allowed" in str(exc.value)


def test_reject_duplicate_keys_passes_through_unique_pairs() -> None:
    assert _reject_duplicate_keys([("a", 1), ("b", 2)]) == {"a": 1, "b": 2}


def test_serialize_recurses_into_list_elements() -> None:
    # Each element must be serialized in place — a mutant that serialized None
    # for every element would yield [None, None, None].
    result = _serialize([date(2026, 1, 2), timedelta(days=1), {"k": date(2026, 1, 3)}])
    assert result == ["2026-01-02", 86400.0, {"k": "2026-01-03"}]


# ---------------------------------------------------------------------------
# DateRange / Dependency / Task.from_dict — defaults and field labels (#3720)
# ---------------------------------------------------------------------------


def test_date_range_from_dict_error_names_the_start_field() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        DateRange.from_dict({"start": "2026/04/01", "end": "2026-04-30"})
    assert str(exc.value) == (
        "Invalid date range: start must be an ISO-8601 date string in YYYY-MM-DD "
        "format, got '2026/04/01'."
    )


def test_date_range_from_dict_error_names_the_end_field() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        DateRange.from_dict({"start": "2026-04-01", "end": "2026/04/30"})
    assert str(exc.value) == (
        "Invalid date range: end must be an ISO-8601 date string in YYYY-MM-DD "
        "format, got '2026/04/30'."
    )


def test_dependency_from_dict_defaults_to_fs_with_no_lag() -> None:
    # Both keys are optional in the documented mapping; omitting them must yield
    # the dataclass defaults, not a parse error or a one-second lag.
    dep = Dependency.from_dict({"predecessor_id": "A", "successor_id": "B"})
    assert dep == Dependency(predecessor_id="A", successor_id="B")
    assert dep.dep_type is DependencyType.FS
    assert dep.lag == timedelta()


def test_dependency_from_dict_bad_type_lists_every_allowed_value() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        Dependency.from_dict({"predecessor_id": "A", "successor_id": "B", "dep_type": "XY"})
    msg = str(exc.value)
    assert re.fullmatch(
        r"Invalid dependency document \('A' -> 'B'\): Invalid dep_type 'XY'; must be one of: "
        r"(FS|FF|SS|SF), (FS|FF|SS|SF), (FS|FF|SS|SF), (FS|FF|SS|SF)\.",
        msg,
    ), msg
    assert {t.value for t in DependencyType} == set(re.findall(r"\b(?:FS|FF|SS|SF)\b", msg))


def test_task_from_dict_float_defaults_are_zero() -> None:
    t = Task.from_dict({"id": "t", "name": "T", "duration": 86400.0})
    assert t.total_float == timedelta()
    assert t.free_float == timedelta()


def test_task_from_dict_reads_both_float_fields_by_name() -> None:
    t = Task.from_dict(
        {
            "id": "t",
            "name": "T",
            "duration": 86400.0,
            "total_float": 172800.0,
            "free_float": 86400.0,
        }
    )
    assert t.total_float == timedelta(days=2)
    assert t.free_float == timedelta(days=1)


# ---------------------------------------------------------------------------
# Calendar.from_dict — defaults, bitmask bounds, and exact messages (#3720)
# ---------------------------------------------------------------------------


def test_calendar_from_dict_empty_mapping_yields_documented_defaults() -> None:
    cal = Calendar.from_dict({})
    assert cal.working_days == 0b0011111
    assert cal.hours_per_day == 8.0
    assert cal.timezone == "UTC"
    assert cal.exceptions == ()
    assert cal == Calendar()


def test_calendar_from_dict_non_mapping_message_names_the_type() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        Calendar.from_dict("weekdays")  # type: ignore[arg-type]
    assert str(exc.value) == "Invalid calendar document: must be a JSON object, got str."


@pytest.mark.parametrize("mask", [0, 1, 127])
def test_calendar_from_dict_accepts_both_bitmask_bounds(mask: int) -> None:
    # [0, 127] is inclusive at both ends: 0 is an all-non-working week (valid, if
    # useless), 127 a seven-day week.
    assert Calendar.from_dict({"working_days": mask}).working_days == mask


@pytest.mark.parametrize("mask", [128, -1])
def test_calendar_from_dict_rejects_masks_outside_the_seven_bits(mask: int) -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        Calendar.from_dict({"working_days": mask})
    assert str(exc.value) == (
        "Invalid calendar document: "
        f"working_days must be an integer bitmask in [0, 127] (got {mask})."
    )


def test_calendar_from_dict_rejects_non_numeric_hours_per_day() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        Calendar.from_dict({"hours_per_day": "eight"})
    assert str(exc.value) == (
        "Invalid calendar document: hours_per_day must be a number (got 'eight')."
    )


def test_calendar_from_dict_rejects_non_string_timezone() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        Calendar.from_dict({"timezone": 5})
    assert str(exc.value) == "Invalid calendar document: timezone must be a string (got 5)."


# ---------------------------------------------------------------------------
# Calendar exception index and compose (#3720)
# ---------------------------------------------------------------------------


def test_exception_index_is_served_from_cache_until_exceptions_change() -> None:
    # The O(log E) lookup (#1206) only pays off if the index is built once. A
    # mutant that never hits the cache still answers correctly — just rebuilds
    # on every is_working_day call — so identity is the observable.
    cal = Calendar(exceptions=[DateRange(start=date(2026, 12, 24), end=date(2026, 12, 26))])
    first = cal._exception_intervals()
    assert cal._exception_intervals() is first
    cal.exceptions = [DateRange(start=date(2027, 1, 1), end=date(2027, 1, 1))]
    rebuilt = cal._exception_intervals()
    assert rebuilt is not first
    # Third array is the prefix sum of each run's mask-working-day count (#4176);
    # Jan 1 2027 is a Friday, one mask-working day.
    assert rebuilt == ([date(2027, 1, 1).toordinal()], [date(2027, 1, 1).toordinal()], [0, 1])


def test_exception_index_merges_adjacent_ranges_into_one_interval() -> None:
    cal = Calendar(
        exceptions=[
            DateRange(start=date(2026, 12, 25), end=date(2026, 12, 28)),
            DateRange(start=date(2026, 12, 22), end=date(2026, 12, 24)),
        ]
    )
    assert cal._exception_intervals() == (
        [date(2026, 12, 22).toordinal()],
        [date(2026, 12, 28).toordinal()],
        # Dec 22-28 2026 is Tue-Mon: 5 mask-working days (Tue-Fri, Mon).
        [0, 5],
    )


def test_exception_index_keeps_a_one_day_gap_as_two_intervals() -> None:
    # Thursday 2026-12-24 sits in the gap and — unlike a weekend gap (#4176) — is
    # itself a mask-working day, so the runs are NOT coalesced across it.
    cal = Calendar(
        exceptions=[
            DateRange(start=date(2026, 12, 22), end=date(2026, 12, 23)),
            DateRange(start=date(2026, 12, 25), end=date(2026, 12, 28)),
        ]
    )
    assert cal._exception_intervals() == (
        [date(2026, 12, 22).toordinal(), date(2026, 12, 25).toordinal()],
        [date(2026, 12, 23).toordinal(), date(2026, 12, 28).toordinal()],
        # 2 mask-working days in Dec 22-23 (Tue-Wed), 2 more in Dec 25-28
        # (Fri, Mon — Sat/Sun off), cumulative [0, 2, 4].
        [0, 2, 4],
    )
    assert cal.is_working_day(date(2026, 12, 24))


def test_exception_index_rebuilds_when_working_days_changes() -> None:
    """The coalescing decision depends on ``working_days``, not just the identity
    of ``exceptions`` (#4176) — reassigning the mask on a live ``Calendar`` must
    invalidate the cached index even though ``exceptions`` itself never changed.
    A mutant that keys the cache on exceptions identity alone would keep serving
    the pre-reassignment index and silently reuse a merge decision made for a
    mask no longer in effect.
    """
    cal = Calendar(
        working_days=0b0011111,  # Mon-Fri
        exceptions=[
            DateRange(start=date(2026, 12, 22), end=date(2026, 12, 23)),  # Tue-Wed
            DateRange(start=date(2026, 12, 25), end=date(2026, 12, 28)),  # Fri-Mon
        ],
    )
    # Thursday 2026-12-24 sits in the gap and is a mask-working day under the
    # default Mon-Fri mask, so the runs stay separate — same fixture as
    # test_exception_index_keeps_a_one_day_gap_as_two_intervals above.
    first = cal._exception_intervals()
    assert first == (
        [date(2026, 12, 22).toordinal(), date(2026, 12, 25).toordinal()],
        [date(2026, 12, 23).toordinal(), date(2026, 12, 28).toordinal()],
        [0, 2, 4],
    )
    assert cal._exception_intervals() is first

    # Same `exceptions` object, but Thursday is no longer a mask-working day, so
    # the whole gap is now mask-off and the runs must coalesce into one.
    cal.working_days = 0b0010111  # Mon, Tue, Wed, Fri — no Thursday
    rebuilt = cal._exception_intervals()
    assert rebuilt is not first
    assert rebuilt == (
        [date(2026, 12, 22).toordinal()],
        [date(2026, 12, 28).toordinal()],
        # Dec 22-28 under Mon/Tue/Wed/Fri: Tue, Wed, Fri, Mon = 4 mask-working days
        # (Thu excluded by the mask, Sat/Sun always excluded).
        [0, 4],
    )


def test_compose_ands_masks_that_are_not_subsets_of_each_other() -> None:
    # Mon-Fri AND Mon-Thu cannot tell AND from "take the last mask", because the
    # last mask is already the intersection. Tue-Fri AND Mon-Wed can: Tue-Wed.
    tue_fri = Calendar(working_days=0b0011110)
    mon_wed = Calendar(working_days=0b0000111)
    assert Calendar.compose([tue_fri, mon_wed]).working_days == 0b0000110
    assert Calendar.compose([mon_wed, tue_fri]).working_days == 0b0000110


# ---------------------------------------------------------------------------
# Project.from_dict / from_json / to_json (#3720)
# ---------------------------------------------------------------------------


def test_project_from_dict_error_names_start_date() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        Project.from_dict({"id": "p", "name": "P", "start_date": "2026/04/02"})
    assert str(exc.value) == (
        "Invalid project document: start_date must be an ISO-8601 date string in "
        "YYYY-MM-DD format, got '2026/04/02'."
    )


def test_project_from_dict_error_names_status_date() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        Project.from_dict(
            {"id": "p", "name": "P", "start_date": "2026-04-02", "status_date": "2026/04/10"}
        )
    assert str(exc.value) == (
        "Invalid project document: status_date must be an ISO-8601 date string in "
        "YYYY-MM-DD format, got '2026/04/10'."
    )


def test_project_from_json_rejects_a_duplicate_key() -> None:
    # The hook is what makes Python agree with the Rust engine's serde, which
    # rejects the same document (#1862). Without it json.loads keeps the last id.
    doc = '{"id": "p", "id": "q", "name": "P", "start_date": "2026-04-02"}'
    with pytest.raises(InvalidScheduleInput) as exc:
        Project.from_json(doc)
    assert str(exc.value) == (
        "Invalid project JSON: Duplicate JSON key 'id' is not allowed in a project document."
    )


def test_project_from_json_deep_nesting_message_is_exact() -> None:
    # The depth at which the C JSON parser gives up is interpreter-dependent:
    # 20,000 overflowed through 3.13 but parses cleanly on 3.14, which let the
    # document fall through to the non-object message and never reach the
    # RecursionError guard this pins. 1,000,000 exceeds it on every supported
    # version and still fails in milliseconds.
    payload = "[" * 1_000_000 + "1" + "]" * 1_000_000
    with pytest.raises(InvalidScheduleInput) as exc:
        Project.from_json(payload)
    assert str(exc.value) == "Project JSON is nested too deeply to parse."


def test_project_to_json_forwards_keyword_arguments() -> None:
    p = Project(id="p", name="P", start_date=date(2026, 4, 2))
    pretty = p.to_json(indent=2)
    assert pretty == json.dumps(p.to_dict(), indent=2)
    assert pretty != p.to_json()


# ---------------------------------------------------------------------------
# _require_str field/message hardening (#4146, for the #4130 rejection)
# ---------------------------------------------------------------------------
#
# The #4130 rejection tests live in ``test_reject_in_both_engines.py``, which the
# mutation gate used to exclude on the mistaken belief that it reads the shared
# ``fixtures/`` tree (it does not; it has counted since #4179). While it was
# excluded, every ``_require_str`` call was executed but unasserted *inside the
# measured suite*: swapping the field name to ``"XXidXX"`` or the
# owner label to ``"PROJECT"`` changed nothing any measured test could see, and
# the score fell 96.6% -> 90.6% on the nightly. These assert the offending field
# **and** the exact message, so the owner label, the field label, the type name
# and the repr of the rejected value are all pinned.


def test_task_from_dict_non_string_id_message_is_exact() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        Task.from_dict({"id": 7, "name": "a", "duration": 86400})
    assert str(exc.value) == "Invalid task document: task id must be a string (got int: 7)."


def test_task_from_dict_non_string_name_message_is_exact() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        Task.from_dict({"id": "a", "name": None, "duration": 86400})
    assert str(exc.value) == (
        "Invalid task document (id 'a'): task name must be a string (got NoneType: None)."
    )


def test_task_from_dict_unhashable_id_message_names_the_container_type() -> None:
    # A list id used to leak a bare TypeError out of the graph (#4130); the type
    # name and the repr both have to survive into the message.
    with pytest.raises(InvalidScheduleInput) as exc:
        Task.from_dict({"id": ["x"], "name": "a", "duration": 86400})
    assert str(exc.value) == ("Invalid task document: task id must be a string (got list: ['x']).")


def test_project_from_dict_non_string_id_message_is_exact() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        Project.from_dict({"id": 7, "name": "P", "start_date": "2026-04-02"})
    assert str(exc.value) == ("Invalid project document: project id must be a string (got int: 7).")


def test_project_from_dict_non_string_name_message_is_exact() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        Project.from_dict({"id": "p", "name": 1.5, "start_date": "2026-04-02"})
    assert str(exc.value) == (
        "Invalid project document: project name must be a string (got float: 1.5)."
    )


def test_project_from_dict_reports_a_nested_task_id_with_the_task_owner_label() -> None:
    # The owner label discriminates the two call sites: a bad id inside ``tasks``
    # is a *task* id, not the project's, and the message must say so.
    with pytest.raises(InvalidScheduleInput) as exc:
        Project.from_dict(
            {
                "id": "p",
                "name": "P",
                "start_date": "2026-04-02",
                "tasks": [{"id": 7, "name": "a", "duration": 86400}],
            }
        )
    assert str(exc.value) == (
        "Invalid project document: tasks[0]: task id must be a string (got int: 7)."
    )


def test_require_str_accepts_a_string_and_ignores_a_missing_key() -> None:
    # Both halves of the guard's condition: a present *string* must pass (a
    # mutant dropping the ``not`` rejects every valid document), and a *missing*
    # key must be left to the caller's own required-field check rather than
    # indexed here (a mutant flipping ``in`` to ``not in`` raises KeyError from
    # inside the guard, which the caller then reports as the wrong failure).
    _require_str({"id": "a"}, "id", "task")  # a present string: no rejection
    _require_str({}, "id", "task")  # absent: not this guard's business
    with pytest.raises(InvalidScheduleInput) as exc:
        Task.from_dict({"name": "a", "duration": 86400})
    assert str(exc.value) == ("Invalid task document: missing required field 'id'.")


def test_require_str_owner_and_field_labels_are_not_interchangeable() -> None:
    # Same value, two owners and two fields: four distinct messages. A mutant
    # that upper-cases, sentinel-wraps, or nulls either label collapses them.
    def msg(call: object) -> str:
        with pytest.raises(InvalidScheduleInput) as exc:
            call()  # type: ignore[operator]
        return str(exc.value)

    assert msg(lambda: _require_str({"id": 1}, "id", "task")) == (
        "task id must be a string (got int: 1)."
    )
    assert msg(lambda: _require_str({"name": 1}, "name", "task")) == (
        "task name must be a string (got int: 1)."
    )
    assert msg(lambda: _require_str({"id": 1}, "id", "project")) == (
        "project id must be a string (got int: 1)."
    )
    assert msg(lambda: _require_str({"name": 1}, "name", "project")) == (
        "project name must be a string (got int: 1)."
    )


# --- #4794: exact-message kill tests for the serializable-field validators ---
#
# Each case asserts the FULL message. A substring or ``raises`` check lets the
# label / operator / constant mutants survive, because the right exception is
# routinely raised with the wrong words.

import math  # noqa: E402
import sys  # noqa: E402
from datetime import datetime  # noqa: E402

from trueppm_scheduler.models import (  # noqa: E402
    DeliveryMode,
    _check_sprint_length,
    _check_velocity_samples,
    _require_number,
    _validate_calendar_fields,
    _validate_dependency_fields,
    _validate_project_fields,
    _validate_project_scalar_fields,
    _validate_task_fields,
)


def _msg(fn: object, *args: object, **kwargs: object) -> str:
    with pytest.raises(InvalidScheduleInput) as exc:
        fn(*args, **kwargs)  # type: ignore[operator]
    return str(exc.value)


def _ok_task(**kw: object) -> Task:
    return Task(id="T", name="n", duration=timedelta(days=1), **kw)  # type: ignore[arg-type]


def _ok_project(**kw: object) -> Project:
    base: dict[str, object] = {
        "id": "p",
        "name": "P",
        "start_date": date(2026, 3, 2),
        "tasks": [_ok_task()],
    }
    base.update(kw)
    return Project(**base)  # type: ignore[arg-type]


def test_valid_objects_pass_every_validator() -> None:
    p = _ok_project(
        calendars={"c": Calendar()},
        velocity_samples=[1, None, 2.5],
        sprint_length_days=14,
        status_date=date(2026, 3, 3),
    )
    _validate_project_fields(p)
    _validate_task_fields(_ok_task(percent_complete=0, story_points=0))
    _validate_task_fields(_ok_task(percent_complete=100))
    _validate_task_fields(_ok_task(delivery_mode=DeliveryMode.SCRUM, calendar_id="c"))


@pytest.mark.parametrize(
    ("field", "value", "expected"),
    [
        (
            "working_days",
            -1,
            "Calendar working_days must be an integer bitmask in [0, 127] (got -1).",
        ),
        (
            "working_days",
            128,
            "Calendar working_days must be an integer bitmask in [0, 127] (got 128).",
        ),
        (
            "working_days",
            True,
            "Calendar working_days must be an integer bitmask in [0, 127] (got True).",
        ),
        (
            "working_days",
            1.0,
            "Calendar working_days must be an integer bitmask in [0, 127] (got 1.0).",
        ),
        ("hours_per_day", "x", "Calendar hours_per_day must be a finite number (got 'x')."),
        (
            "hours_per_day",
            float("inf"),
            "Calendar hours_per_day must be a finite number (got inf).",
        ),
        ("timezone", 5, "Calendar timezone must be a string (got int: 5)."),
    ],
)
def test_validate_calendar_fields_messages(field: str, value: object, expected: str) -> None:
    cal = Calendar()
    setattr(cal, field, value)
    assert _msg(_validate_calendar_fields, cal, "Calendar") == expected


def test_validate_calendar_fields_accepts_bitmask_bounds() -> None:
    _validate_calendar_fields(Calendar(working_days=0), "Calendar")
    _validate_calendar_fields(Calendar(working_days=127), "Calendar")


def test_validate_calendar_fields_exceptions_messages() -> None:
    cal = Calendar()
    cal.exceptions = ["x"]  # type: ignore[list-item]
    assert (
        _msg(_validate_calendar_fields, cal, "L")
        == "L exceptions must contain only DateRange instances (got str: 'x')."
    )
    bad = DateRange(start=date(2026, 1, 2), end=date(2026, 1, 3))
    object.__setattr__(bad, "start", "s")
    cal.exceptions = [bad]
    assert (
        _msg(_validate_calendar_fields, cal, "L")
        == "L exception start must be a date (got str: 's')."
    )
    bad2 = DateRange(start=date(2026, 1, 2), end=date(2026, 1, 3))
    object.__setattr__(bad2, "end", datetime(2026, 1, 3))
    cal.exceptions = [bad2]
    assert _msg(_validate_calendar_fields, cal, "L") == (
        "L exception end must be a date (got datetime: datetime.datetime(2026, 1, 3, 0, 0))."
    )
    inv = DateRange(start=date(2026, 1, 2), end=date(2026, 1, 3))
    object.__setattr__(inv, "end", date(2026, 1, 1))
    cal.exceptions = [inv]
    assert (
        _msg(_validate_calendar_fields, cal, "L")
        == "L exception end (2026-01-01) must be >= start (2026-01-02)."
    )
    one_day = DateRange(start=date(2026, 1, 2), end=date(2026, 1, 2))
    cal.exceptions = [one_day]
    _validate_calendar_fields(cal, "L")  # end == start is legal


def test_validate_task_fields_messages() -> None:
    t = _ok_task()
    t.id = 5  # type: ignore[assignment]
    assert _msg(_validate_task_fields, t) == "Task id must be a string (got int: 5)."
    t = _ok_task()
    t.name = None  # type: ignore[assignment]
    assert _msg(_validate_task_fields, t) == "Task 'T' name must be a string (got NoneType: None)."
    t = _ok_task()
    t.duration = 3  # type: ignore[assignment]
    assert _msg(_validate_task_fields, t) == "Task 'T' duration must be a timedelta (got int: 3)."
    for name in ("total_float", "free_float"):
        t = _ok_task()
        setattr(t, name, None)
        assert _msg(_validate_task_fields, t) == (
            f"Task 'T' {name} must be a timedelta (got NoneType: None)."
        )
    for name in ("optimistic_duration", "most_likely_duration", "pessimistic_duration"):
        t = _ok_task()
        setattr(t, name, 1)
        assert _msg(_validate_task_fields, t) == (
            f"Task 'T' {name} must be a timedelta (got int: 1)."
        )
        setattr(t, name, None)
        _validate_task_fields(t)  # optional
    for name in (
        "planned_start",
        "planned_finish",
        "early_start",
        "early_finish",
        "late_start",
        "late_finish",
        "actual_start",
        "actual_finish",
        "scheduled_start",
        "live_day_end_on",
    ):
        t = _ok_task()
        setattr(t, name, "2026-01-01")
        assert _msg(_validate_task_fields, t) == (
            f"Task 'T' {name} must be a date or None (got str: '2026-01-01')."
        )
    for name in (
        "is_critical",
        "milestone_at_day_end",
        "zero_remaining",
        "live_link_at_day_end",
        "milestone_link_at_day_end",
    ):
        t = _ok_task()
        setattr(t, name, 1)
        assert _msg(_validate_task_fields, t) == f"Task 'T' {name} must be a bool (got 1)."


@pytest.mark.parametrize("pct", [None, -0.5, 100.5, "x", True, float("nan"), float("inf")])
def test_validate_task_percent_complete_message(pct: object) -> None:
    t = _ok_task()
    t.percent_complete = pct  # type: ignore[assignment]
    assert _msg(_validate_task_fields, t) == (
        f"Task 'T' percent_complete must be a number in [0, 100] (got {pct!r})."
    )


def test_validate_task_story_points_delivery_mode_calendar_id() -> None:
    t = _ok_task()
    t.story_points = float("nan")
    assert _msg(_validate_task_fields, t) == (
        "Task 'T' story_points must be a finite number (got nan)."
    )
    t = _ok_task()
    t.story_points = "3"  # type: ignore[assignment]
    assert _msg(_validate_task_fields, t) == (
        "Task 'T' story_points must be a finite number (got '3')."
    )
    t = _ok_task()
    t.delivery_mode = "scrum"  # type: ignore[assignment]
    assert _msg(_validate_task_fields, t) == (
        "Task 'T' delivery_mode must be a DeliveryMode or None (got 'scrum')."
    )
    t = _ok_task()
    t.calendar_id = 3  # type: ignore[assignment]
    assert _msg(_validate_task_fields, t) == ("Task 'T' calendar_id must be a string (got int: 3).")


def test_validate_dependency_fields_messages() -> None:
    d = Dependency(predecessor_id="a", successor_id="b")
    _validate_dependency_fields(d)
    d = Dependency(predecessor_id=1, successor_id="b")  # type: ignore[arg-type]
    assert _msg(_validate_dependency_fields, d) == (
        "Dependency predecessor_id must be a string (got int: 1)."
    )
    d = Dependency(predecessor_id="a", successor_id=None)  # type: ignore[arg-type]
    assert _msg(_validate_dependency_fields, d) == (
        "Dependency successor_id must be a string (got NoneType: None)."
    )
    d = Dependency(predecessor_id="a", successor_id="b", dep_type="FS")  # type: ignore[arg-type]
    allowed = ", ".join(t.value for t in DependencyType)
    assert _msg(_validate_dependency_fields, d) == (
        f"Invalid dependency type 'FS'; must be one of: {allowed}."
    )
    d = Dependency(predecessor_id="a", successor_id="b", lag=1)  # type: ignore[arg-type]
    assert _msg(_validate_dependency_fields, d) == (
        "Dependency 'a' → 'b' lag must be a timedelta (got int: 1)."
    )


def test_check_timedelta_field_messages() -> None:
    t = _ok_task()
    t.duration = timedelta(microseconds=1) * 10**3 + timedelta(0)
    _validate_task_fields(t)
    t.duration = timedelta.max  # total_seconds() round-trip loses precision
    msg = _msg(_validate_task_fields, t)
    assert msg == f"Task 'T' duration {timedelta.max!r} cannot be represented exactly in seconds."


def test_validate_project_scalar_fields_messages() -> None:
    p = _ok_project()
    p.id = 1  # type: ignore[assignment]
    assert _msg(_validate_project_scalar_fields, p) == "Project id must be a string (got int: 1)."
    p = _ok_project()
    p.name = None  # type: ignore[assignment]
    assert _msg(_validate_project_scalar_fields, p) == (
        "Project name must be a string (got NoneType: None)."
    )
    p = _ok_project()
    p.start_date = None  # type: ignore[assignment]
    assert _msg(_validate_project_scalar_fields, p) == (
        "Project start_date must be a date (got NoneType: None)."
    )
    p = _ok_project()
    p.start_date = datetime(2026, 3, 2)
    assert "Project start_date must be a date (got datetime:" in _msg(
        _validate_project_scalar_fields, p
    )
    p = _ok_project()
    p.status_date = "x"  # type: ignore[assignment]
    assert _msg(_validate_project_scalar_fields, p) == (
        "Project status_date must be a date or None (got str: 'x')."
    )
    p = _ok_project()
    p.tasks = ()  # type: ignore[assignment]
    assert _msg(_validate_project_scalar_fields, p) == (
        "Project tasks must be a list of Task (got tuple)."
    )
    p = _ok_project()
    p.tasks = [_ok_task(), "x"]  # type: ignore[list-item]
    assert _msg(_validate_project_scalar_fields, p) == (
        "Project tasks must be a list of Task (got list)."
    )
    p = _ok_project()
    p.dependencies = ()  # type: ignore[assignment]
    assert _msg(_validate_project_scalar_fields, p) == (
        "Project dependencies must be a list of Dependency (got tuple)."
    )
    p = _ok_project()
    p.dependencies = [Dependency(predecessor_id="a", successor_id="b"), 1]  # type: ignore[list-item]
    assert _msg(_validate_project_scalar_fields, p) == (
        "Project dependencies must be a list of Dependency (got list)."
    )
    p = _ok_project()
    p.calendar = None  # type: ignore[assignment]
    assert _msg(_validate_project_scalar_fields, p) == (
        "Project calendar must be a Calendar (got NoneType)."
    )


def test_validate_project_calendars_dict_rules() -> None:
    cal = Calendar()
    for bad in ([("a", cal)], {1: cal}, {"a": "x"}, {"ok": cal, "bad": 3}):
        p = _ok_project()
        p.calendars = bad  # type: ignore[assignment]
        assert _msg(_validate_project_scalar_fields, p) == (
            f"Project calendars must be a dict of str calendar id to Calendar (got {bad!r})."
        )
    p = _ok_project(calendars={"a": cal})
    _validate_project_scalar_fields(p)
    p = _ok_project(calendars={})
    _validate_project_scalar_fields(p)


def test_validate_project_velocity_and_sprint_messages() -> None:
    p = _ok_project()
    p.velocity_samples = "ab"  # type: ignore[assignment]
    assert _msg(_validate_project_scalar_fields, p) == (
        "velocity_samples must be a list of numbers (got 'ab')."
    )
    for bad in (float("inf"), "x", True):
        p = _ok_project()
        p.velocity_samples = [1, bad]  # type: ignore[list-item]
        assert _msg(_validate_project_scalar_fields, p) == (
            f"velocity_samples must contain only finite numbers (got {bad!r})."
        )
    p = _ok_project(velocity_samples=(1, None))  # tuple + None entries are legal
    _validate_project_scalar_fields(p)
    for bad in (True, 2.5, "7"):
        p = _ok_project()
        p.sprint_length_days = bad  # type: ignore[assignment]
        assert _msg(_validate_project_scalar_fields, p) == (
            f"sprint_length_days must be an integer (got {bad!r})."
        )


def test_validate_project_fields_labels_each_calendar_and_recurses() -> None:
    bad = Calendar()
    bad.hours_per_day = "x"  # type: ignore[assignment]
    p = _ok_project(calendars={"night": bad})
    assert _msg(_validate_project_fields, p) == (
        "Calendar 'night' hours_per_day must be a finite number (got 'x')."
    )
    p = _ok_project()
    p.calendar.hours_per_day = "x"  # type: ignore[assignment]
    assert _msg(_validate_project_fields, p) == (
        "Calendar hours_per_day must be a finite number (got 'x')."
    )
    t = _ok_task()
    t.name = 1  # type: ignore[assignment]
    p = _ok_project(tasks=[t])
    assert _msg(_validate_project_fields, p) == "Task 'T' name must be a string (got int: 1)."
    p = _ok_project(dependencies=[Dependency(predecessor_id="a", successor_id="b", lag=3)])  # type: ignore[arg-type]
    assert "lag must be a timedelta" in _msg(_validate_project_fields, p)


def test_require_number_messages_and_range_boundary() -> None:
    with pytest.raises(ValueError) as exc:
        _require_number("1", "Duration")
    assert str(exc.value) == "Duration must be a number, got str: '1'."
    with pytest.raises(ValueError) as exc:
        _require_number(True, "F")
    assert str(exc.value) == "F must be a number, got bool: True."
    biggest = int(sys.float_info.max)
    _require_number(biggest, "F")
    _require_number(-biggest, "F")
    _require_number(2**63, "F")
    for over in (biggest + 1, -biggest - 1):
        with pytest.raises(ValueError) as exc:
            _require_number(over, "F")
        assert str(exc.value) == "F is out of range for a finite number."


def test_check_velocity_samples_messages() -> None:
    _check_velocity_samples(None)
    _check_velocity_samples([])
    _check_velocity_samples([1, None, 2.5])
    with pytest.raises(ValueError) as exc:
        _check_velocity_samples("ab")
    assert str(exc.value) == "velocity_samples must be a list (got str: 'ab')."
    with pytest.raises(ValueError) as exc:
        _check_velocity_samples(())
    assert str(exc.value) == "velocity_samples must be a list (got tuple: ())."
    with pytest.raises(ValueError) as exc:
        _check_velocity_samples([1, "x"])
    assert str(exc.value) == "velocity_samples must be a number, got str: 'x'."
    with pytest.raises(ValueError) as exc:
        _check_velocity_samples([1, math.inf])
    assert str(exc.value) == "velocity_samples must be finite numbers (got inf)."
    with pytest.raises(ValueError) as exc:
        _check_velocity_samples([math.nan])
    assert str(exc.value) == "velocity_samples must be finite numbers (got nan)."


def test_check_sprint_length_messages() -> None:
    _check_sprint_length(None)
    _check_sprint_length(1)
    _check_sprint_length(14)
    # A zero or negative sprint silently disabled velocity forecasting (#5013).
    for bad in (0, -3):
        with pytest.raises(ValueError) as exc:
            _check_sprint_length(bad)
        assert str(exc.value) == f"sprint_length_days must be a positive integer (got {bad})."
    for bad in (True, 2.5, "7"):
        with pytest.raises(ValueError) as exc:
            _check_sprint_length(bad)
        assert str(exc.value) == f"sprint_length_days must be an integer (got {bad!r})."


def test_parse_timedelta_error_messages_and_passthrough() -> None:
    td = timedelta(days=2)
    assert _parse_timedelta(td, "lag") is td
    assert _parse_timedelta(86400, "lag") == timedelta(days=1)
    assert _parse_timedelta(0.5, "lag") == timedelta(seconds=0.5)
    with pytest.raises(ValueError) as exc:
        _parse_timedelta(float("inf"), "lag")
    assert str(exc.value) == "lag must be a finite number of seconds, got inf."
    with pytest.raises(ValueError) as exc:
        _parse_timedelta(float("nan"), "lag")
    assert str(exc.value) == "lag must be a finite number of seconds, got nan."
    with pytest.raises(ValueError) as exc:
        _parse_timedelta(1e300, "lag")
    assert str(exc.value) == "lag is out of range, got 1e+300."
    with pytest.raises(ValueError) as exc:
        _parse_timedelta("5", "lag")
    assert str(exc.value) == "lag must be a number, got str: '5'."
    with pytest.raises(ValueError) as exc:
        _parse_timedelta(86400.0000001, "lag")
    assert str(exc.value).startswith("lag 86400.0000001s carries sub-microsecond")


# --- #4794: from_dict / compose / Calendar messages and the exception-run helpers ---


def test_daterange_non_date_bound_messages() -> None:
    assert (
        _msg(DateRange, start="x", end=date(2026, 1, 1))
        == "DateRange start must be a date (got str)."
    )
    assert (
        _msg(DateRange, start=date(2026, 1, 1), end=5) == "DateRange end must be a date (got int)."
    )


def test_task_from_dict_calendar_id_and_delivery_mode_messages() -> None:
    base = {"id": "a", "name": "n", "duration": 86400}
    assert _msg(Task.from_dict, {**base, "calendar_id": 5}) == (
        "Invalid task document (id 'a'): calendar_id must be a string or null (got 5)."
    )
    assert _msg(Task.from_dict, {**base, "delivery_mode": "x"}) == (
        "Invalid task document (id 'a'): Invalid delivery_mode 'x'; must be one of: "
        f"{', '.join(m.value for m in DeliveryMode)}."
    )
    assert len(list(DeliveryMode)) == 2  # the join separator is only visible with >= 2 members


def test_dependency_from_dict_messages() -> None:
    assert _msg(Dependency.from_dict, {"predecessor_id": 1, "successor_id": "b"}) == (
        "Invalid dependency document (? -> 'b'): "
        "dependency predecessor_id must be a string (got int: 1)."
    )
    assert _msg(Dependency.from_dict, {"predecessor_id": "a", "successor_id": 2}) == (
        "Invalid dependency document ('a' -> ?): "
        "dependency successor_id must be a string (got int: 2)."
    )
    assert _msg(Dependency.from_dict, {"predecessor_id": "a", "successor_id": "b", "lag": "x"}) == (
        "Invalid dependency document ('a' -> 'b'): lag must be a number, got str: 'x'."
    )
    assert _msg(Dependency.from_dict, {"predecessor_id": "a"}) == (
        "Invalid dependency document ('a' -> ?): missing required field 'successor_id'."
    )


def test_calendar_from_dict_and_compose_messages() -> None:
    assert _msg(Calendar.from_dict, {"hours_per_day": float("inf")}) == (
        "Invalid calendar document: hours_per_day must be a finite number (got inf)."
    )
    assert _msg(Calendar.from_dict, {"exceptions": {}}) == (
        "Invalid calendar document: exceptions must be a list (got dict: {})."
    )
    assert _msg(Calendar.compose, 5) == "calendars must be an iterable of Calendar (got int)."
    assert _msg(Calendar.compose, [Calendar(), 3]) == (
        "calendars must contain only Calendar instances (got int)."
    )
    cal = Calendar()
    cal.hours_per_day = "x"  # type: ignore[assignment]
    assert _msg(cal.to_dict) == "Calendar hours_per_day must be a finite number (got 'x')."


def test_project_from_dict_rejects_non_string_calendar_key() -> None:
    doc = {"id": "p", "name": "n", "start_date": "2026-01-01", "calendars": {1: {}}}
    assert _msg(Project.from_dict, doc) == (
        "Invalid project document: calendars keys must be string calendar ids."
    )


def test_field_helpers_exact_messages() -> None:
    from trueppm_scheduler.models import (
        _check_finite,
        _check_percent_range,
        _list_field,
        _require_bool,
    )

    for fn, args, expected in (
        (_check_finite, ({"x": "a"}, "x"), "x must be a number, got str: 'a'."),
        (_list_field, ({"x": 5}, "x"), "x must be a list (got int: 5)."),
        (_require_bool, ({"x": 5}, "x"), "x must be a boolean, got int: 5."),
        (
            _check_percent_range,
            ({"percent_complete": 101},),
            "percent_complete must be between 0 and 100.",
        ),
        (
            _check_percent_range,
            ({"percent_complete": -1},),
            "percent_complete must be between 0 and 100.",
        ),
    ):
        with pytest.raises(ValueError) as exc:
            fn(*args)
        assert str(exc.value) == expected
    _check_percent_range({"percent_complete": 0})
    _check_percent_range({"percent_complete": 100})
    _check_percent_range({})


def test_validate_rejects_none_for_required_timedeltas() -> None:
    t = _ok_task()
    t.duration = None  # type: ignore[assignment]
    assert _msg(_validate_task_fields, t) == (
        "Task 'T' duration must be a timedelta (got NoneType: None)."
    )
    d = Dependency(predecessor_id="a", successor_id="b")
    d.lag = None  # type: ignore[assignment]
    assert _msg(_validate_dependency_fields, d) == (
        "Dependency 'a' → 'b' lag must be a timedelta (got NoneType: None)."
    )


def test_validate_project_calendar_type_name_in_message() -> None:
    p = _ok_project()
    p.calendar = "weekdays"  # type: ignore[assignment]
    assert _msg(_validate_project_scalar_fields, p) == (
        "Project calendar must be a Calendar (got str)."
    )


def test_exception_run_is_none_before_the_first_run() -> None:
    cal = Calendar(
        exceptions=[
            DateRange(start=date(2026, 3, 10), end=date(2026, 3, 11)),
            DateRange(start=date(2026, 3, 20), end=date(2026, 3, 21)),
        ]
    )
    assert cal._exception_run(date(2026, 3, 1).toordinal()) is None
    assert cal._exception_run(date(2026, 3, 15).toordinal()) is None
    assert cal._exception_run(date(2026, 3, 22).toordinal()) is None
    assert cal._exception_run(date(2026, 3, 10).toordinal()) == (
        date(2026, 3, 10).toordinal(),
        date(2026, 3, 11).toordinal(),
    )


def test_exception_mask_days_empty_and_clipped_spans() -> None:
    empty = Calendar()
    assert empty._exception_mask_days(1, 100) == 0
    # Mon 2026-03-09..Fri 03-13 and Mon 03-16..Fri 03-20 (weekend between is mask-off,
    # so the two runs coalesce into one 10-day closure with 10 working days).
    cal = Calendar(
        exceptions=[
            DateRange(start=date(2026, 3, 9), end=date(2026, 3, 13)),
            DateRange(start=date(2026, 3, 23), end=date(2026, 3, 27)),
        ]
    )
    o = date.toordinal
    assert cal._exception_mask_days(o(date(2026, 3, 1)), o(date(2026, 4, 1))) == 10
    # Clipped on the left and on the right.
    assert cal._exception_mask_days(o(date(2026, 3, 11)), o(date(2026, 3, 24))) == 3 + 1
    assert cal._exception_mask_days(o(date(2026, 3, 1)), o(date(2026, 3, 10))) == 1
    # A span past the last run overlaps nothing.
    assert cal._exception_mask_days(o(date(2026, 3, 28)), o(date(2026, 4, 30))) == 0
    # Inverted / empty spans contribute nothing.
    assert cal._exception_mask_days(o(date(2026, 3, 11)), o(date(2026, 3, 11))) == 0
    # Spanning three runs exercises the prefix-sum middle term.
    three = Calendar(
        exceptions=[
            DateRange(start=date(2026, 3, 2), end=date(2026, 3, 2)),
            DateRange(start=date(2026, 3, 9), end=date(2026, 3, 10)),
            DateRange(start=date(2026, 3, 16), end=date(2026, 3, 16)),
        ]
    )
    assert three._exception_mask_days(o(date(2026, 3, 1)), o(date(2026, 3, 31))) == 4
    assert three._exception_mask_days(o(date(2026, 3, 2)), o(date(2026, 3, 17))) == 4
    assert three._exception_mask_days(o(date(2026, 3, 3)), o(date(2026, 3, 16))) == 2


def _date_annotated_task_fields() -> list[str]:
    """Every ``Task`` field whose resolved annotation admits a ``date``.

    Read from the dataclass itself, independently of the validator's own field list,
    so a date field added to ``Task`` without a guard fails here (#2866).
    """
    hints = typing.get_type_hints(Task)
    return [
        f.name
        for f in dataclasses.fields(Task)
        if date in typing.get_args(hints[f.name]) or hints[f.name] is date
    ]


def test_every_date_annotated_task_field_is_type_checked() -> None:
    """A wrong-typed value in ANY date field of ``Task`` is refused by ``schedule()``."""
    names = _date_annotated_task_fields()
    assert "scheduled_start" in names
    for name in names:
        t = _ok_task()
        setattr(t, name, timedelta(days=1))
        with pytest.raises(InvalidScheduleInput, match=f"Task 'T' {name} must be a date"):
            schedule(Project(id="p", name="P", start_date=date(2026, 3, 2), tasks=[t]))


@dataclasses.dataclass
class _Respelled:
    """Date fields spelled every way a union can be written."""

    a: date | None = None
    b: None | date = None  # noqa: RUF036, RUF100 - the spelling is the point
    c: Optional[date] = None  # noqa: UP045 - the spelling is the point
    d: typing.Union[date, None] = None  # noqa: UP007
    e: date = date(2026, 1, 1)
    f: int | None = None


def _string_matched(cls: type) -> tuple[str, ...]:
    """A hypothetical string-matching derivation: match the annotation source string."""
    return tuple(
        f.name
        for f in dataclasses.fields(cls)
        if f.type in ("date | None", "date", "Optional[date]")
    )


def test_task_date_fields_derivation_ignores_union_spelling() -> None:
    from trueppm_scheduler.models import _date_field_names

    assert _date_field_names(_Respelled) == ("a", "b", "c", "d", "e")
    # Negative control: the string-matching derivation drops ``b`` and ``d``.
    assert _string_matched(_Respelled) == ("a", "c", "e")


def test_task_date_fields_cover_every_date_annotated_field() -> None:
    from trueppm_scheduler.models import _TASK_DATE_FIELDS

    assert list(_TASK_DATE_FIELDS) == _date_annotated_task_fields()


def test_span_date_inputs_are_task_date_fields() -> None:
    from trueppm_scheduler.engine.validate import _SPAN_DATE_INPUTS
    from trueppm_scheduler.models import _TASK_DATE_FIELDS

    assert set(_TASK_DATE_FIELDS) >= _SPAN_DATE_INPUTS


# ---------------------------------------------------------------------------
# Bounded error text and summarizing reprs (#5571)
# ---------------------------------------------------------------------------


class Unprintable:
    """A value whose ``repr`` raises, so the type-only description is used."""

    def __repr__(self) -> str:
        raise RuntimeError("no")


def test_short_list_counts_what_it_left_out() -> None:
    assert _short_list(range(10)) == "0, 1, 2, 3, 4, 5, 6, 7, 8, 9"
    assert _short_list(range(11)) == "0, 1, 2, 3, 4, 5, 6, 7, 8, 9, … (+1 more)"
    assert _short_list(range(13)) == "0, 1, 2, 3, 4, 5, 6, 7, 8, 9, … (+3 more)"


def test_count_separates_thousands_up_to_64_bits() -> None:
    assert _count(1_234_567) == "1,234,567"
    assert _count(2**63) == "9,223,372,036,854,775,808"
    assert _count(2**64) == "18446744073709551616"


def test_error_text_escapes_control_characters_and_marks_a_cut() -> None:
    assert _error_text(ValueError("café\x1b")) == "café\\x1b"
    assert _error_text(ValueError("a" * 200)) == "a" * 200
    assert _error_text(ValueError("a" * 201)) == "a" * 200 + "…"


def test_date_repr_of_a_non_date_is_a_short_repr_of_that_value() -> None:
    assert _date_repr(date(2026, 1, 5)) == "2026-01-05"
    assert _date_repr("soon") == "'soon'"
    assert _date_repr("x" * 100) == "'" + "x" * 38 + "…"


def test_short_repr_limits_and_fallbacks() -> None:
    # A repr exactly at the limit is shown whole.
    assert _short_repr("a" * 198) == "'" + "a" * 198 + "'"
    assert _short_repr("abc", 1) == "…"
    assert _short_repr(10**5000) == f"<int of {(10**5000).bit_length()} bits>"
    assert _short_repr(Unprintable()) == "<Unprintable>"


def test_summary_repr_shows_capped_ids_and_marks_only_what_it_hides() -> None:
    assert _summary_repr("abc") == "'abc'"
    assert _summary_repr("x" * 100) == "'" + "x" * 38 + "…"
    assert _summary_repr([1, 2, 3]) == "<3: 1, 2, 3>"
    assert _summary_repr([1, 2, 3, 4]) == "<4: 1, 2, 3, …>"
    long_id = Task(id="i" * 100, name="n", duration=timedelta(days=1))
    assert _summary_repr([long_id]) == "<1: '" + "i" * 38 + "…>"


def test_project_repr_caps_its_id_and_name() -> None:
    project = Project(id="i" * 100, name="n" * 100, start_date=date(2026, 1, 5))
    text = repr(project)
    assert "id='" + "i" * 38 + "…, name='" + "n" * 38 + "…, start_date=2026-01-05" in text


@pytest.mark.parametrize(
    ("value", "message"),
    [
        ([], "children_map must be a dict of summary id -> child ids or None (got list)."),
        ({1: []}, "children_map contains a non-string summary id 1."),
        ({"s": "a"}, "children_map['s'] must be a list of child ids (got str)."),
        ({"s": [2]}, "children_map['s'] contains a non-string child id 2."),
    ],
)
def test_children_map_shape_error_names_the_offender(value: object, message: str) -> None:
    assert _children_map_shape_error(value) == message


@pytest.mark.parametrize("mode", [5, "zigzag"])
def test_bad_delivery_mode_names_the_value(mode: object) -> None:
    with pytest.raises(InvalidScheduleInput) as info:
        Task.from_dict({"id": "a", "name": "a", "duration": 0, "delivery_mode": mode})
    assert str(info.value) == (
        f"Invalid task document (id 'a'): Invalid delivery_mode {mode!r}; "
        "must be one of: waterfall, scrum."
    )


@pytest.mark.parametrize("dep_type", [5, "XX"])
def test_bad_dependency_type_is_named_from_dict(dep_type: object) -> None:
    with pytest.raises(InvalidScheduleInput) as info:
        Dependency.from_dict({"predecessor_id": "a", "successor_id": "b", "dep_type": dep_type})
    assert str(info.value) == (
        f"Invalid dependency document ('a' -> 'b'): Invalid dep_type {dep_type!r}; "
        "must be one of: FS, FF, SS, SF."
    )


def test_non_finite_literal_is_named() -> None:
    with pytest.raises(InvalidScheduleInput, match=r"Non-finite JSON literal 'NaN' is not"):
        Project.from_json('{"id": NaN}')


@pytest.mark.parametrize("key", ["live_link_at_day_end", "milestone_link_at_day_end"])
def test_link_instant_flags_must_be_bools(key: str) -> None:
    with pytest.raises(InvalidScheduleInput, match=rf"{key} must be a"):
        Task.from_dict({"id": "a", "name": "a", "duration": 0, key: "yes"})


def test_null_percent_complete_is_refused_by_name() -> None:
    with pytest.raises(InvalidScheduleInput) as info:
        Task.from_dict({"id": "a", "name": "a", "duration": 0, "percent_complete": None})
    assert str(info.value).endswith("percent_complete must be a number, got NoneType: None.")


def _one_task_project(**task_fields: object) -> Project:
    task = Task(id="a", name="a", duration=timedelta(days=1))
    for name, value in task_fields.items():
        setattr(task, name, value)
    return Project(id="p", name="p", start_date=date(2026, 1, 5), tasks=[task])


def test_summary_at_day_end_error_names_task_and_value() -> None:
    with pytest.raises(InvalidScheduleInput) as info:
        schedule(_one_task_project(summary_at_day_end="yes"))
    assert str(info.value) == "Task 'a' summary_at_day_end must be a bool or None (got 'yes')."


@pytest.mark.parametrize("length", [0, -1])
def test_sprint_length_must_be_positive(length: int) -> None:
    project = _one_task_project()
    project.sprint_length_days = length
    with pytest.raises(InvalidScheduleInput) as info:
        project.to_dict()
    assert str(info.value) == f"sprint_length_days must be a positive integer (got {length})."


def test_a_lag_that_cannot_round_trip_through_seconds_is_refused() -> None:
    # Far enough out that a float of seconds drops the last microsecond.
    lag = timedelta(days=999_999_999, microseconds=1)
    dependency = Dependency(predecessor_id="a", successor_id="b", lag=lag)
    with pytest.raises(InvalidScheduleInput, match="cannot be represented exactly"):
        dependency.to_dict()


def test_an_invalid_calendar_is_named_calendar() -> None:
    calendar = Calendar()
    calendar.working_days = 200
    with pytest.raises(InvalidScheduleInput) as info:
        next_working_day(date(2026, 1, 5), calendar)
    assert str(info.value).startswith("Calendar working_days must be")


# Judged equivalent among the #5571 survivors (no input distinguishes them):
#
# * ``optional=None``/omitted/``False`` passed to a field check where the original
#   passes ``False``, or where the call is guarded by ``is not None``: ``None`` is
#   falsy and the ``optional`` branch is unreachable for a present value
#   (``_validate_task_fields``, ``_validate_calendar_fields``,
#   ``_validate_dependency_fields``, ``_validate_project_scalar_fields``,
#   ``_timedelta_field_fast``).
# * ``type(None) is ...`` and ``or`` for ``and`` in the fast-path guards of those
#   functions: only the shortcut is lost, and the full check accepts the same values.
# * ``_check_timedelta_field`` ``exact = None``: falsy, same refusal.
# * ``_error_text`` ``"UNICODE_ESCAPE"`` / ``"ASCII"``: codec names ignore case.
# * ``_mask_days_between`` ``n < 0``: zero days count zero either way.
# * ``_short_repr`` ``len(value) >= limit``: slicing to ``limit`` is then a no-op.
# * ``Calendar._exception_intervals`` ``zip(strict=...)``: the lists are one length.
