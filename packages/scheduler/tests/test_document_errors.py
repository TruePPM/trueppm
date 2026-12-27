"""What ``from_dict`` / ``from_json`` say about a document they refuse (#5028, #5029).

Every message names the field, and where the object holding it is: a task's index and
id, a dependency's index and endpoints, a calendar's key. The assertions are on the
whole message, because an embedder shows it to a user as is.

The unknown-key policy is one rule for every object of the document: a key the format
does not define is refused, never dropped.
"""

from __future__ import annotations

import copy
import json
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date, timedelta
from types import MappingProxyType
from typing import Any

import pytest

from trueppm_scheduler import (
    PROJECT_FORMAT_VERSION,
    Calendar,
    DateRange,
    Dependency,
    InvalidScheduleInput,
    Project,
    Task,
    schedule,
)

_BASE: dict[str, Any] = {
    "id": "p",
    "name": "n",
    "start_date": "2026-01-05",
    "tasks": [
        {"id": "a", "name": "A", "duration": 86400},
        {"id": "b", "name": "B", "duration": 86400},
    ],
    "dependencies": [{"predecessor_id": "a", "successor_id": "b"}],
}

_Mutation = Callable[[dict[str, Any]], Any]


def _refusal(call: Callable[[Any], Any], data: Any) -> str:
    with pytest.raises(InvalidScheduleInput) as exc:
        call(data)
    return str(exc.value)


def _project_refusal(mutate: _Mutation) -> str:
    """The message for ``_BASE`` with one mutation, read both ways in."""
    doc = copy.deepcopy(_BASE)
    mutate(doc)
    message = _refusal(Project.from_dict, doc)
    assert _refusal(Project.from_json, json.dumps(doc)) == message
    prefix = "Invalid project document: "
    assert message.startswith(prefix)
    return message[len(prefix) :]


def _task(**fields: Any) -> _Mutation:
    return lambda d: d["tasks"][1].update(fields)


def _dep(**fields: Any) -> _Mutation:
    return lambda d: d["dependencies"][0].update(fields)


# --- #5028: the field and the object it is on -------------------------------


@pytest.mark.parametrize(
    ("mutate", "expected"),
    [
        (_task(duration="x"), "duration must be a number, got str: 'x'."),
        (_task(optimistic_duration="x"), "optimistic_duration must be a number, got str: 'x'."),
        (_task(most_likely_duration="x"), "most_likely_duration must be a number, got str: 'x'."),
        (_task(pessimistic_duration="x"), "pessimistic_duration must be a number, got str: 'x'."),
        (_task(total_float="x"), "total_float must be a number, got str: 'x'."),
        (_task(free_float="x"), "free_float must be a number, got str: 'x'."),
        (_task(total_float=1e300), "total_float is out of range, got 1e+300."),
        (
            _task(actual_start="2026-13-01"),
            "actual_start is not a real calendar date, got '2026-13-01'.",
        ),
        (
            _task(planned_start="2026-02-30"),
            "planned_start is not a real calendar date, got '2026-02-30'.",
        ),
        (_task(is_critical=1), "is_critical must be a boolean, got int: 1."),
        (_task(percent_complete=101), "percent_complete must be between 0 and 100."),
        (
            _task(delivery_mode="x"),
            "Invalid delivery_mode 'x'; must be one of: waterfall, scrum.",
        ),
        (lambda d: d["tasks"][1].pop("duration"), "missing required field 'duration'."),
        (lambda d: d["tasks"][1].pop("name"), "missing required field 'name'."),
    ],
)
def test_task_error_names_the_field_the_index_and_the_id(mutate: _Mutation, expected: str) -> None:
    assert _project_refusal(mutate) == f"tasks[1] (id 'b'): {expected}"


@pytest.mark.parametrize(
    ("mutate", "expected"),
    [
        (lambda d: d["tasks"][1].pop("id"), "tasks[1]: missing required field 'id'."),
        (_task(id=7), "tasks[1]: task id must be a string (got int: 7)."),
        (lambda d: d["tasks"].insert(0, 5), "tasks[0]: must be a JSON object, got int."),
        (lambda d: d["tasks"].append([]), "tasks[2]: must be a JSON object, got list."),
    ],
)
def test_task_without_a_usable_id_is_named_by_index(mutate: _Mutation, expected: str) -> None:
    assert _project_refusal(mutate) == expected


@pytest.mark.parametrize(
    ("mutate", "expected"),
    [
        (_dep(lag="x"), "('a' -> 'b'): lag must be a number, got str: 'x'."),
        (_dep(dep_type="XY"), "('a' -> 'b'): Invalid dep_type 'XY'; must be one of: "),
        (_dep(dep_type=None), "('a' -> 'b'): Invalid dep_type None; must be one of: "),
        (_dep(successor_id=2), "('a' -> ?): dependency successor_id must be a string"),
        (
            lambda d: d["dependencies"][0].pop("successor_id"),
            "('a' -> ?): missing required field 'successor_id'.",
        ),
        (
            lambda d: d["dependencies"][0].pop("predecessor_id"),
            "(? -> 'b'): missing required field 'predecessor_id'.",
        ),
    ],
)
def test_dependency_error_names_the_field_and_both_endpoints(
    mutate: _Mutation, expected: str
) -> None:
    assert _project_refusal(mutate).startswith(f"dependencies[0] {expected}")


def test_dependency_without_endpoints_is_named_by_index() -> None:
    assert _project_refusal(lambda d: d["dependencies"].append({})) == (
        "dependencies[1]: missing required field 'predecessor_id'."
    )
    assert _project_refusal(lambda d: d["dependencies"].append(None)) == (
        "dependencies[1]: must be a JSON object, got NoneType."
    )


@pytest.mark.parametrize(
    ("mutate", "expected"),
    [
        (lambda d: d.pop("start_date"), "missing required field 'start_date'."),
        (lambda d: d.pop("id"), "missing required field 'id'."),
        (lambda d: d.pop("name"), "missing required field 'name'."),
        (
            lambda d: d.update(start_date="2026-13-01"),
            "start_date is not a real calendar date, got '2026-13-01'.",
        ),
        (lambda d: d.update(calendar=[]), "calendar: must be a JSON object, got list."),
        (
            lambda d: d.update(calendar={"working_days": 200}),
            "calendar: working_days must be an integer bitmask in [0, 127] (got 200).",
        ),
        (
            lambda d: d.update(calendar={"exceptions": [_HOLIDAY, {"start": "2026-01-01"}]}),
            "calendar: exceptions[1]: missing required field 'end'.",
        ),
        (
            lambda d: d.update(calendar={"exceptions": [{**_HOLIDAY, "end": "2025-12-31"}]}),
            "calendar: exceptions[0]: end (2025-12-31) must be >= start (2026-01-01)",
        ),
        (lambda d: d.update(calendars=[]), "calendars must be a JSON object, got list."),
        (
            lambda d: d.update(calendars={"night": {"timezone": 5}}),
            "calendars['night']: timezone must be a string (got 5).",
        ),
    ],
)
def test_project_and_calendar_errors_name_the_field(mutate: _Mutation, expected: str) -> None:
    assert _project_refusal(mutate) == expected


_HOLIDAY = {"start": "2026-01-01", "end": "2026-01-01"}


@pytest.mark.parametrize(
    ("text", "kind"),
    [("[]", "list"), ("5", "int"), ("null", "NoneType"), ('"s"', "str"), ("true", "bool")],
)
def test_a_document_that_is_not_an_object_says_so(text: str, kind: str) -> None:
    expected = f"Invalid project document: must be a JSON object, got {kind}."
    assert _refusal(Project.from_json, text) == expected
    assert _refusal(Project.from_dict, json.loads(text)) == expected


@pytest.mark.parametrize(
    ("read", "prefix"),
    [
        (Task.from_dict, "Invalid task document"),
        (Dependency.from_dict, "Invalid dependency document"),
        (Calendar.from_dict, "Invalid calendar document"),
        (DateRange.from_dict, "Invalid date range"),
    ],
)
def test_a_direct_call_on_a_non_object_says_so(read: Callable[[Any], Any], prefix: str) -> None:
    assert _refusal(read, []) == f"{prefix}: must be a JSON object, got list."


def test_a_direct_call_names_the_id_too() -> None:
    assert _refusal(Task.from_dict, {"id": "b", "name": "B"}) == (
        "Invalid task document (id 'b'): missing required field 'duration'."
    )
    assert _refusal(Dependency.from_dict, {"predecessor_id": "a", "successor_id": "b", "x": 1}) == (
        "Invalid dependency document ('a' -> 'b'): unknown key(s): 'x'."
    )


def test_the_original_error_is_chained() -> None:
    with pytest.raises(InvalidScheduleInput) as exc:
        Task.from_dict({"id": "b", "name": "B", "duration": "x"})
    assert isinstance(exc.value.__cause__, ValueError)


def test_any_mapping_is_a_document() -> None:
    task = Task.from_dict(MappingProxyType(_BASE["tasks"][0]))  # type: ignore[arg-type]
    assert task == Task(id="a", name="A", duration=timedelta(days=1))


# --- Echoed input stays escaped and bounded (#5468) --------------------------


def test_a_long_id_neither_floods_the_message_nor_hides_the_reason() -> None:
    long_id = "\x1b\n" + "z" * 100_000
    shown = "'\\x1b\\n" + "z" * 72 + "…"
    message = _project_refusal(_task(id=long_id, duration="x"))
    assert message == f"tasks[1] (id {shown}): duration must be a number, got str: 'x'."
    link = _project_refusal(_dep(predecessor_id=long_id, successor_id=long_id, lag="x"))
    assert link == (f"dependencies[0] ({shown} -> {shown}): lag must be a number, got str: 'x'.")
    registry = _project_refusal(lambda d: d.update(calendars={long_id: 5}))
    assert registry == f"calendars[{shown}]: must be a JSON object, got int."


def test_a_long_value_is_cut_after_the_field_name() -> None:
    message = _project_refusal(_task(duration="y" * 100_000))
    reason = "duration must be a number, got str: '" + "y" * 200
    assert message == f"tasks[1] (id 'b'): {reason[:200]}…"


def test_unknown_keys_are_escaped_and_the_list_is_bounded() -> None:
    assert _project_refusal(lambda d: d.update({"\x1b" + "k" * 100_000: 1})) == (
        "unknown key(s): '\\x1b" + "k" * 34 + "…."
    )
    many = _project_refusal(lambda d: d.update({f"k{i}": 1 for i in range(50_000)}))
    assert many == (
        "unknown key(s): " + ", ".join(f"'k{i}'" for i in range(10)) + ", … (+49990 more)."
    )


# --- #5029: one unknown-key policy for every object ---------------------------


@pytest.mark.parametrize(
    ("mutate", "where"),
    [
        (lambda d: d.update(foo=1), ""),
        (_task(foo=1), "tasks[1] (id 'b'): "),
        (_dep(foo=1), "dependencies[0] ('a' -> 'b'): "),
        (lambda d: d.update(calendar={"foo": 1}), "calendar: "),
        (lambda d: d.update(calendars={"n": {"foo": 1}}), "calendars['n']: "),
        (
            lambda d: d.update(calendar={"exceptions": [{**_HOLIDAY, "foo": 1}]}),
            "calendar: exceptions[0]: ",
        ),
    ],
    ids=["project", "task", "dependency", "calendar", "calendars", "exception"],
)
def test_an_unknown_key_is_refused_on_every_object(mutate: _Mutation, where: str) -> None:
    assert _project_refusal(mutate) == f"{where}unknown key(s): 'foo'."


def test_a_misspelled_required_key_is_named_before_the_missing_one() -> None:
    def rename(d: dict[str, Any]) -> None:
        d["tasks"][1]["durations"] = d["tasks"][1].pop("duration")

    assert _project_refusal(rename) == "tasks[1] (id 'b'): unknown key(s): 'durations'."


def test_a_non_string_key_is_an_unknown_key() -> None:
    doc = {**_BASE["tasks"][0], 5: 1}
    assert _refusal(Task.from_dict, doc) == ("Invalid task document (id 'a'): unknown key(s): 5.")


@pytest.mark.parametrize("key", ["_exc_cache", "_checked"])
def test_a_private_calendar_attribute_is_not_a_document_key(key: str) -> None:
    assert _refusal(Calendar.from_dict, {key: 1}) == (
        f"Invalid calendar document: unknown key(s): '{key}'."
    )


def test_every_key_to_dict_writes_is_read_back() -> None:
    """Computed fields are part of the format: the round trip stays an identity."""
    project = Project(
        id="p",
        name="P",
        start_date=date(2026, 1, 5),
        tasks=[
            Task(id="a", name="A", duration=timedelta(days=2), calendar_id="n"),
            Task(id="m", name="M", duration=timedelta(0)),
        ],
        dependencies=[Dependency(predecessor_id="a", successor_id="m")],
        calendar=Calendar(
            exceptions=[DateRange(start=date(2026, 1, 6), end=date(2026, 1, 6))],
        ),
        calendars={"n": Calendar(working_days=127)},
    )
    project.tasks = list(schedule(project).tasks)
    assert project.tasks[0].early_start is not None
    text = project.to_json()
    assert Project.from_json(text) == project
    assert Project.from_json(text).to_json() == text


def test_a_task_subclass_reads_its_own_fields() -> None:
    @dataclass(kw_only=True)
    class Costed(Task):
        rate: float = 0.0

    assert Costed.from_dict({**_BASE["tasks"][0], "rate": 2.5}).rate == 2.5
    assert "unknown key(s): 'rate'." in _refusal(Task.from_dict, {**_BASE["tasks"][0], "rate": 1})


# --- #5029: format_version ----------------------------------------------------


def test_format_version_is_optional_and_never_written() -> None:
    assert PROJECT_FORMAT_VERSION == 1
    plain = Project.from_dict(_BASE)
    assert Project.from_dict({**_BASE, "format_version": 1}) == plain
    # A version 1 document is one that states no version, so a document (and any hash
    # or seed derived from it) is the same as before the key existed.
    assert "format_version" not in plain.to_dict()


@pytest.mark.parametrize(
    ("version", "shown"),
    [(2, "2"), (0, "0"), (1.0, "1.0"), (True, "True"), ("1", "'1'"), (None, "None")],
)
def test_an_unsupported_format_version_is_refused(version: Any, shown: str) -> None:
    # Reported before the unknown key: the version is why the key is there.
    assert _project_refusal(lambda d: d.update(format_version=version, new_field=1)) == (
        f"unsupported format_version {shown}; this release reads version 1."
    )


def test_format_version_belongs_to_the_project_only() -> None:
    assert _project_refusal(_task(format_version=1)) == (
        "tasks[1] (id 'b'): unknown key(s): 'format_version'."
    )
