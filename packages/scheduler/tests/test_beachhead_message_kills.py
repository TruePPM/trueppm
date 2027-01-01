"""Exact bounded-repr, validator-message and CLI-note behavior (#5377 mutation survivors).

These texts are what a library caller gets as a 400 detail and what a CLI user reads,
and the suite asserted only fragments of them, so mutating the cap, the id shown or a
sentence changed nothing.
"""

from __future__ import annotations

import sys
from datetime import date, timedelta
from typing import Any

import pytest

from trueppm_scheduler import (
    Calendar,
    Dependency,
    InvalidScheduleInput,
    Project,
    Task,
    cli,
    models,
    schedule,
)

_START = date(2026, 1, 5)


def _task(tid: str = "A", **kw: Any) -> Task:
    kw.setdefault("duration", timedelta(days=5))
    return Task(id=tid, name=tid, **kw)


def _project(*tasks: Task, **kw: Any) -> Project:
    return Project(id="p", name="P", start_date=_START, tasks=list(tasks) or [_task()], **kw)


def _refusal(project: Project) -> str:
    with pytest.raises(InvalidScheduleInput) as excinfo:
        schedule(project)
    return str(excinfo.value)


class TestBoundedRepr:
    def test_count_uses_separators_up_to_64_bits_then_a_bounded_repr(self) -> None:
        assert models._count(1234567) == "1,234,567"
        assert models._count(2**63) == "9,223,372,036,854,775,808"
        assert models._count(2**64) == "18446744073709551616"

    def test_short_repr_of_an_unreprable_value_names_its_type(self) -> None:
        class Hostile:
            def __repr__(self) -> str:
                raise RuntimeError("no")

        assert models._short_repr(Hostile()) == "<Hostile>"
        assert models._short_repr(10**5000) == f"<int of {(10**5000).bit_length()} bits>"

    def test_short_repr_keeps_a_repr_of_exactly_the_limit(self) -> None:
        assert models._short_repr("abc", 5) == "'abc'"
        assert models._short_repr("abcd", 5) == "'abc…"

    def test_error_text_caps_at_200_and_escapes_controls(self) -> None:
        assert models._error_text(ValueError("x" * 200)) == "x" * 200
        assert models._error_text(ValueError("x" * 201)) == "x" * 200 + "…"
        assert models._error_text(ValueError("a\nb")) == "a\\nb"

    @pytest.mark.parametrize(
        ("count", "tail"), [(9, ""), (10, ""), (11, ", … (+1 more)"), (13, ", … (+3 more)")]
    )
    def test_short_list_shows_ten_items_and_counts_the_rest(self, count: int, tail: str) -> None:
        shown = ", ".join(str(i) for i in range(min(count, 10)))
        assert models._short_list(range(count), str) == shown + tail

    def test_summary_repr(self) -> None:
        assert models._summary_repr([]) == "<0>"
        assert models._summary_repr(["a", "b", "c"]) == "<3: 'a', 'b', 'c'>"
        assert models._summary_repr(["a", "b", "c", "d"]) == "<4: 'a', 'b', 'c', …>"
        assert models._summary_repr("abc") == "'abc'"
        assert models._summary_repr("z" * 100) == models._short_repr("z" * 100, 40)
        assert models._summary_repr(["y" * 100]) == f"<1: {models._short_repr('y' * 100, 40)}>"
        assert (
            models._summary_repr([_task("A"), Dependency(predecessor_id="A", successor_id="B")])
            == "<2: 'A', 'A->B'>"
        )

    def test_date_repr(self) -> None:
        assert models._date_repr(_START) == "2026-01-05"
        assert models._date_repr("soon") == "'soon'"
        assert models._date_repr("s" * 100) == models._short_repr("s" * 100, 40)

    def test_project_repr_caps_id_and_name_at_40(self) -> None:
        project = Project(id="i" * 100, name="n" * 100, start_date=_START, tasks=[])

        text = repr(project)

        assert f"id={models._short_repr('i' * 100, 40)}, " in text
        assert f"name={models._short_repr('n' * 100, 40)}, " in text


class TestValidatorMessages:
    @pytest.mark.parametrize(
        ("value", "message"),
        [
            (3, "children_map must be a dict of summary id -> child ids or None (got int)."),
            ({7: []}, "children_map contains a non-string summary id 7."),
            ({"S": 3}, "children_map['S'] must be a list of child ids (got int)."),
            ({"S": [9]}, "children_map['S'] contains a non-string child id 9."),
        ],
    )
    def test_children_map_shape(self, value: Any, message: str) -> None:
        assert models._children_map_shape_error(value) == message

    def test_summary_at_day_end_names_task_and_value(self) -> None:
        assert _refusal(_project(_task(summary_at_day_end=1))) == (
            "Task 'A' summary_at_day_end must be a bool or None (got 1)."
        )

    def test_sub_microsecond_lag_is_refused(self) -> None:
        project = _project(
            _task("A"),
            _task("B"),
            dependencies=[
                Dependency(
                    predecessor_id="A", successor_id="B", lag=timedelta(days=1, microseconds=1)
                )
            ],
        )

        assert "Dependency 'A' → 'B' lag" in _refusal(project)

    @pytest.mark.parametrize("bad", [0, -1])
    def test_sprint_length_must_be_positive(self, bad: int) -> None:
        assert _refusal(_project(sprint_length_days=bad)) == (
            f"sprint_length_days must be a positive integer (got {bad})."
        )

    def test_invalid_calendar_is_labeled_calendar(self) -> None:
        calendar = Calendar()
        calendar.working_days = "nope"  # type: ignore[assignment]

        with pytest.raises(InvalidScheduleInput, match=r"^Calendar "):
            calendar._ensure_valid()


class TestCliNotes:
    @pytest.mark.parametrize(
        "missing",
        ["optimistic_duration", "most_likely_duration", "pessimistic_duration"],
    )
    def test_three_point_estimate_needs_all_three(self, missing: str) -> None:
        estimate = {
            "optimistic_duration": timedelta(days=1),
            "most_likely_duration": timedelta(days=2),
            "pessimistic_duration": timedelta(days=3),
        }
        assert cli._has_three_point_estimate(_task(**estimate))
        assert not cli._has_three_point_estimate(_task(**{**estimate, missing: None}))

    def test_print_note_wraps_at_78_without_splitting_hyphenated_words(
        self, capsys: pytest.CaptureFixture[str]
    ) -> None:
        cli._print_note("a" * 70 + " three-point")
        cli._print_note("b" * 76)
        cli._print_note("c" * 70 + " ddddd")

        assert capsys.readouterr().out == (
            f"\n  {'a' * 70}\n  three-point\n\n  {'b' * 76}\n\n  {'c' * 70} ddddd\n"
        )

    def _note(self, project: Project, capsys: pytest.CaptureFixture[str]) -> str:
        cli._explain_collapse(project, _START, _START)
        return " ".join(capsys.readouterr().out.split())

    def test_collapse_onto_another_date_says_planned_duration(
        self, capsys: pytest.CaptureFixture[str]
    ) -> None:
        cli._explain_collapse(_project(), date(2026, 2, 2), _START)

        assert " ".join(capsys.readouterr().out.split()) == (
            "Every run finished on the same date, 2026-02-02. That is not the "
            "deterministic CPM finish (2026-01-05), which takes each task at its planned "
            "duration."
        )

    @pytest.mark.parametrize(("count", "subject"), [(1, "task carries"), (2, "tasks carry")])
    def test_collapse_with_estimates(
        self, capsys: pytest.CaptureFixture[str], count: int, subject: str
    ) -> None:
        tasks = [
            _task(
                f"T{i}",
                optimistic_duration=timedelta(days=5),
                most_likely_duration=timedelta(days=5),
                pessimistic_duration=timedelta(days=5),
            )
            for i in range(count)
        ]

        assert self._note(_project(*tasks), capsys) == (
            f"Every run finished on the same date even though {count} {subject} a "
            "three-point estimate: none of that work moves the finish (for example it "
            "has float, its samples do not exceed its duration, or it is complete), so "
            "the simulation collapsed onto the deterministic CPM finish."
        )

    @pytest.mark.parametrize(("count", "subject"), [(1, "task is"), (2, "tasks are")])
    def test_collapse_with_velocity_sampled_stories(
        self,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
        count: int,
        subject: str,
    ) -> None:
        monkeypatch.setattr(cli, "_velocity_points", lambda p: [t.id for t in p.tasks])
        project = _project(*[_task(f"T{i}") for i in range(count)])

        assert f"even though {count} {subject} sampled from velocity history" in self._note(
            project, capsys
        )

    @pytest.mark.parametrize(
        "command", [[], ["schedule"], ["monte-carlo"]], ids=["root", "schedule", "monte-carlo"]
    )
    def test_help_keeps_the_project_file_layout(
        self,
        capsys: pytest.CaptureFixture[str],
        monkeypatch: pytest.MonkeyPatch,
        command: list[str],
    ) -> None:
        monkeypatch.setattr(sys, "argv", ["trueppm-scheduler", *command, "--help"])

        with pytest.raises(SystemExit):
            cli.main()

        # The default formatter would re-flow the epilog into one paragraph.
        assert cli._PROJECT_FILE_HELP.strip() in capsys.readouterr().out
