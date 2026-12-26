"""Assertion-hardening tests for the CLI (#2330 — mutation survivors).

``test_cli.py`` covers the golden paths; mutation testing (``scheduler:mutation``,
#2282) showed that ``cli.main`` / ``_cmd_schedule`` / ``_cmd_monte_carlo`` still
had large clusters of *executed-but-unasserted* lines: help/label string
literals, ``indent=``/``prog=`` keyword values, the critical-path marker, and the
schedule error path. These pin the exact user-visible output and argparse wiring
so a regression in any of them fails a test rather than only a mutant.

The golden strings below are deliberate literals (not f-strings mirroring the
source): the CLI's human output *is* a contract, and a change to it must break a
test on purpose.
"""

from __future__ import annotations

import json
import sys
from datetime import date, timedelta
from pathlib import Path

import pytest

from trueppm_scheduler import Calendar, DeliveryMode, Dependency, Project, Task
from trueppm_scheduler.cli import _explain_collapse, _has_three_point_estimate, _print_note, main

# Exact human-output fragments (see cli._cmd_schedule / _cmd_monte_carlo).
_SCHEDULE_HEADER = (
    "ID                   Name                           "
    "ES           EF           LS           LF             TF  CP"
)


def _fs_chain_file(tmp_path: Path) -> str:
    """A fully-critical 3-task FS chain A→B→C (every task on the critical path)."""
    project = Project(
        id="p1",
        name="Demo Project",
        start_date=date(2026, 3, 2),  # Monday
        tasks=[
            Task(id="A", name="Design", duration=timedelta(days=5)),
            Task(id="B", name="Build", duration=timedelta(days=4)),
            Task(id="C", name="Verify", duration=timedelta(days=2)),
        ],
        dependencies=[
            Dependency(predecessor_id="A", successor_id="B"),
            Dependency(predecessor_id="B", successor_id="C"),
        ],
        calendar=Calendar(),
    )
    path = tmp_path / "chain.json"
    path.write_text(project.to_json())
    return str(path)


def _parallel_file(tmp_path: Path) -> str:
    """A→C and B→C where B floats (4 days), so B is off the critical path.

    Gives one non-critical row (no ``*`` marker, TF > 0) and two critical rows
    (``*`` marker, TF 0) in the human schedule table.
    """
    project = Project(
        id="p2",
        name="Para",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(id="A", name="Alpha", duration=timedelta(days=5)),
            Task(id="B", name="Beta", duration=timedelta(days=1)),
            Task(id="C", name="Gamma", duration=timedelta(days=1)),
        ],
        dependencies=[
            Dependency(predecessor_id="A", successor_id="C"),
            Dependency(predecessor_id="B", successor_id="C"),
        ],
        calendar=Calendar(),
    )
    path = tmp_path / "para.json"
    path.write_text(project.to_json())
    return str(path)


def _estimated_file(tmp_path: Path) -> str:
    """A→B chain where both tasks carry a wide three-point estimate.

    ``_parallel_file`` has no PERT values, so it simulates to a single date; this
    one gives the CLI a genuinely spread distribution (p50 < p95) to render.
    """
    project = Project(
        id="p3",
        name="Est",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(
                id="A",
                name="Alpha",
                duration=timedelta(days=10),
                optimistic_duration=timedelta(days=4),
                most_likely_duration=timedelta(days=10),
                pessimistic_duration=timedelta(days=30),
            ),
            Task(
                id="B",
                name="Beta",
                duration=timedelta(days=10),
                optimistic_duration=timedelta(days=4),
                most_likely_duration=timedelta(days=10),
                pessimistic_duration=timedelta(days=30),
            ),
        ],
        dependencies=[Dependency(predecessor_id="A", successor_id="B")],
        calendar=Calendar(),
    )
    path = tmp_path / "est.json"
    path.write_text(project.to_json())
    return str(path)


def _cycle_file(tmp_path: Path) -> str:
    """A→B→A — schedule() raises CyclicDependencyError, driving the error path."""
    project = Project(
        id="c1",
        name="Cyclic",
        start_date=date(2026, 3, 2),
        tasks=[
            Task(id="A", name="A", duration=timedelta(days=1)),
            Task(id="B", name="B", duration=timedelta(days=1)),
        ],
        dependencies=[
            Dependency(predecessor_id="A", successor_id="B"),
            Dependency(predecessor_id="B", successor_id="A"),
        ],
        calendar=Calendar(),
    )
    path = tmp_path / "cycle.json"
    path.write_text(project.to_json())
    return str(path)


def _run(argv: list[str], monkeypatch: pytest.MonkeyPatch, prog: str = "trueppm-scheduler") -> None:
    monkeypatch.setattr(sys, "argv", [prog, *argv])
    main()


def _run_expect_exit(
    argv: list[str], monkeypatch: pytest.MonkeyPatch, prog: str = "trueppm-scheduler"
) -> int:
    monkeypatch.setattr(sys, "argv", [prog, *argv])
    with pytest.raises(SystemExit) as exc:
        main()
    code = exc.value.code
    return int(code) if code is not None else 0


# ---------------------------------------------------------------------------
# argparse wiring: prog, description, required subcommand, subcommand/arg help.
# ---------------------------------------------------------------------------


def test_top_level_help_uses_explicit_prog_and_lists_subcommands(
    capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    # argv[0] is deliberately NOT the prog: an explicit prog="trueppm-scheduler"
    # must win, so prog=None (which would fall back to this basename) is caught.
    code = _run_expect_exit(["--help"], monkeypatch, prog="some-other-binary-42")
    out = capsys.readouterr().out
    assert code == 0
    assert "usage: trueppm-scheduler" in out
    assert "some-other-binary-42" not in out
    assert "TruePPM scheduling engine — CPM and Monte Carlo" in out
    # Subcommand help strings surface in the parent parser's command list.
    assert "Run CPM on a project JSON file" in out
    assert "Run Monte Carlo simulation" in out
    # No literal has been mangled with mutmut's XX...XX sentinel wrapping.
    assert "XX" not in out


def test_missing_subcommand_is_a_usage_error(
    capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    # required=True on the subparsers: no command must exit 2, not run anything.
    code = _run_expect_exit([], monkeypatch)
    assert code == 2
    err = capsys.readouterr().err
    assert "usage: trueppm-scheduler" in err
    # dest="command" names the missing argument; without it argparse says "{schedule,...}".
    assert "the following arguments are required: command" in err


def test_schedule_subcommand_help_text(capsys: pytest.CaptureFixture[str], monkeypatch) -> None:
    code = _run_expect_exit(["schedule", "--help"], monkeypatch)
    out = capsys.readouterr().out
    assert code == 0
    assert "Path to project JSON file" in out
    assert "Output as JSON" in out
    assert "XX" not in out


def test_monte_carlo_subcommand_help_text(capsys: pytest.CaptureFixture[str], monkeypatch) -> None:
    code = _run_expect_exit(["monte-carlo", "--help"], monkeypatch)
    out = capsys.readouterr().out
    assert code == 0
    assert "Path to project JSON file" in out
    assert "Number of simulations (default: 10000)" in out
    assert "RNG seed for reproducibility" in out
    assert "Include full distribution in JSON output" in out
    assert "Output as JSON" in out
    assert "XX" not in out


# ---------------------------------------------------------------------------
# schedule: human table formatting + JSON indentation + error path.
# ---------------------------------------------------------------------------


def test_schedule_human_table_header_is_exact(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    _run(["schedule", _fs_chain_file(tmp_path)], monkeypatch)
    out = capsys.readouterr().out
    assert _SCHEDULE_HEADER in out
    # The rule under the header matches its width (len == 112).
    assert "-" * len(_SCHEDULE_HEADER) in out


def test_schedule_human_start_finish_line(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    _run(["schedule", _parallel_file(tmp_path)], monkeypatch)
    out = capsys.readouterr().out
    assert "Project: Para" in out
    # A→C/B→C parallel plan spans 2026-03-02 .. 2026-03-09 (weekends skipped).
    assert "Start:   2026-03-02  Finish: 2026-03-09" in out


def test_schedule_human_rows_mark_critical_and_show_float(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    _run(["schedule", _parallel_file(tmp_path)], monkeypatch)
    lines = capsys.readouterr().out.splitlines()
    alpha = next(ln for ln in lines if ln.startswith("A "))
    beta = next(ln for ln in lines if ln.startswith("B "))
    gamma = next(ln for ln in lines if ln.startswith("C "))
    # Critical rows carry the trailing " *" marker and TF 0.
    assert alpha.rstrip().endswith("   0 *")
    assert gamma.rstrip().endswith("   0 *")
    # The floating row: TF 4, no marker.
    assert beta.rstrip().endswith("   4")
    assert not beta.rstrip().endswith("*")
    assert "Beta" in beta


def test_schedule_human_critical_path_is_a_list(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    _run(["schedule", _parallel_file(tmp_path)], monkeypatch)
    out = capsys.readouterr().out
    assert "Critical path: [A, C]" in out
    assert "→" not in out.split("Critical path:")[1]
    assert "B" not in out.split("Critical path:")[1]  # B is not on the path


def test_schedule_json_is_pretty_printed(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    _run(["schedule", "--json", _fs_chain_file(tmp_path)], monkeypatch)
    out = capsys.readouterr().out
    data = json.loads(out)
    assert data["project_id"] == "p1"
    # indent=2 → each top-level key sits at exactly 2 spaces (indent=3 would be 3).
    assert any(ln.startswith('  "project_id"') for ln in out.splitlines())


def test_schedule_error_path_reports_and_exits(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    code = _run_expect_exit(["schedule", _cycle_file(tmp_path)], monkeypatch)
    err = capsys.readouterr().err
    assert code == 1
    # The message is prefixed with "error: " and carries the engine's detail,
    # not a bare None.
    assert err.startswith("error: ")
    assert "Cyclic dependency detected" in err


# ---------------------------------------------------------------------------
# monte-carlo: human line formatting, JSON indentation, default runs.
# ---------------------------------------------------------------------------


def test_monte_carlo_human_lines_are_exact(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    _run(["monte-carlo", "--runs", "1000", "--seed", "7", _parallel_file(tmp_path)], monkeypatch)
    out = capsys.readouterr().out
    # runs count is thousands-separated; project name is echoed in parentheses.
    assert "Monte Carlo — 1,000 runs  (Para)" in out
    assert "  P50 (median):  " in out
    assert "  P80:           " in out
    assert "  P95:           " in out


def test_schedule_human_finish_is_labeled_earliest_feasible(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    # The CPM finish is a deterministic earliest-feasible date, not a commitment
    # date (#2437). The human output must say so, or a CLI user has no way to
    # learn it before pasting the number into a status report.
    _run(["schedule", _parallel_file(tmp_path)], monkeypatch)
    out = capsys.readouterr().out
    assert "(earliest feasible — run 'monte-carlo' for confidence dates)" in out


def test_monte_carlo_percentiles_carry_their_reading(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    # Bare "P50:"/"P80:" labels leave the reader to guess which one to commit to.
    _run(["monte-carlo", "--runs", "500", "--seed", "7", _estimated_file(tmp_path)], monkeypatch)
    out = capsys.readouterr().out
    assert "midpoint — later than the CPM finish, not a commitment" in out
    assert "← commit to this date" in out
    assert "external or contractual deadlines" in out
    # A project with real estimates has a spread, so it must NOT claim collapse.
    assert "no uncertainty to model" not in out


def test_monte_carlo_explains_a_collapsed_distribution(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    # _parallel_file carries no three-point estimates, so every run finishes on
    # the same day. That is a correct result, but reads as a broken simulation
    # unless the output says why (#2437).
    _run(["monte-carlo", "--runs", "500", "--seed", "7", _parallel_file(tmp_path)], monkeypatch)
    out = capsys.readouterr().out
    assert "Every run finished on the same date" in out
    assert "no uncertainty to model" in out


def test_monte_carlo_json_output_carries_no_prose(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    # --json is machine output: the interpretation lines belong to the human
    # path only and must never contaminate a parseable payload.
    _run(
        ["monte-carlo", "--json", "--runs", "300", "--seed", "7", _parallel_file(tmp_path)],
        monkeypatch,
    )
    out = capsys.readouterr().out
    json.loads(out)  # would raise if prose leaked into the payload
    assert "commit to this date" not in out


def test_monte_carlo_json_is_pretty_printed(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    _run(
        ["monte-carlo", "--json", "--runs", "300", "--seed", "7", _parallel_file(tmp_path)],
        monkeypatch,
    )
    out = capsys.readouterr().out
    json.loads(out)
    # indent=2 → top-level keys at exactly 2 spaces (indent=3 would be 3).
    assert any(ln.startswith('  "p50"') for ln in out.splitlines())


def test_monte_carlo_error_path_reports_and_exits(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    code = _run_expect_exit(["monte-carlo", "--seed", "1", _cycle_file(tmp_path)], monkeypatch)
    err = capsys.readouterr().err
    assert code == 1
    assert err.startswith("error: ")
    assert "Cyclic dependency detected" in err


def test_monte_carlo_seed_makes_full_distribution_reproducible(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    # A coarse p50/p80/p95 match can coincide across two *unseeded* runs of a
    # low-variance project; comparing the full 300-sample distribution does not,
    # so this pins that the --seed value is actually threaded to the engine.
    pf = _parallel_file(tmp_path)
    args = ["monte-carlo", "--json", "--distribution", "--runs", "300", "--seed", "13", pf]
    _run(args, monkeypatch)
    first = json.loads(capsys.readouterr().out)["distribution"]
    _run(args, monkeypatch)
    second = json.loads(capsys.readouterr().out)["distribution"]
    assert first == second
    assert len(first) == 300


def test_monte_carlo_runs_defaults_to_ten_thousand(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    # No --runs: the argparse default (10_000) must reach the engine.
    _run(["monte-carlo", "--json", "--seed", "1", _parallel_file(tmp_path)], monkeypatch)
    data = json.loads(capsys.readouterr().out)
    assert data["runs"] == 10_000


# ---------------------------------------------------------------------------
# mutmut 3.8.0 survivors (#3720).
# ---------------------------------------------------------------------------


def test_monte_carlo_seed_reproduces_a_distribution_that_can_vary(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    # The reproducibility test above runs on _parallel_file, which has no
    # three-point estimates: every run lands on one date whatever the seed, so it
    # still passed with --seed dropped on the way to the engine. A spread project
    # is the only input on which a seed is observable.
    ef = _estimated_file(tmp_path)
    args = ["monte-carlo", "--json", "--distribution", "--runs", "300", "--seed", "13", ef]
    _run(args, monkeypatch)
    first = json.loads(capsys.readouterr().out)["distribution"]
    _run(args, monkeypatch)
    second = json.loads(capsys.readouterr().out)["distribution"]
    assert len(set(first)) > 1  # the premise: this input actually varies
    assert first == second


def test_monte_carlo_collapsed_explanation_is_exact(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    _run(["monte-carlo", "--runs", "500", "--seed", "7", _parallel_file(tmp_path)], monkeypatch)
    out = capsys.readouterr().out
    assert out.endswith(
        "\n\n  Every run finished on the same date: no task carries a three-point estimate,\n"
        "  so the simulation has no uncertainty to model and collapsed onto the\n"
        "  deterministic CPM finish.\n"
    )


def _estimated_task_with_float_file(tmp_path: Path) -> str:
    """Task B carries a three-point estimate but has float, so it never moves the finish."""
    project = Project(
        id="p5",
        name="Float",
        start_date=date(2026, 1, 5),
        tasks=[
            Task(id="a", name="A", duration=timedelta(days=20)),
            Task(
                id="b",
                name="B",
                duration=timedelta(days=2),
                optimistic_duration=timedelta(days=1),
                most_likely_duration=timedelta(days=2),
                pessimistic_duration=timedelta(days=5),
            ),
        ],
    )
    path = tmp_path / "float.json"
    path.write_text(project.to_json())
    return str(path)


def test_monte_carlo_collapse_with_an_estimate_does_not_say_there_is_none(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    _run(
        ["monte-carlo", "--runs", "500", "--seed", "1", _estimated_task_with_float_file(tmp_path)],
        monkeypatch,
    )
    out = capsys.readouterr().out
    assert "no task carries a three-point" not in out
    flat = " ".join(out.split())  # the note is wrapped
    assert "even though 1 task carries a three-point" in flat
    assert "work moves the finish (for example it has float" in flat


def test_monte_carlo_p50_caption_does_not_say_later_when_equal_to_cpm(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    _run(
        ["monte-carlo", "--runs", "500", "--seed", "1", _estimated_task_with_float_file(tmp_path)],
        monkeypatch,
    )
    out = capsys.readouterr().out
    assert "P50 (median):  2026-01-30   midpoint, not a commitment\n" in out
    assert "later than the CPM finish" not in out


def test_schedule_earliest_feasible_line_sits_directly_above_the_header(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    _run(["schedule", _parallel_file(tmp_path)], monkeypatch)
    out = capsys.readouterr().out
    assert (
        "\n         (earliest feasible — run 'monte-carlo' for confidence dates)\n\n"
        + _SCHEDULE_HEADER
        + "\n"
    ) in out


# --- #4718: terminal-escape injection from untrusted document strings ---------

_EVIL = "A\x1b]0;PWNED\x07\x1b[2J\x9b8m\x7fZ"


def _assert_terminal_safe(text: str) -> None:
    bad = [c for c in text if (ord(c) < 0x20 and c != "\n") or 0x7F <= ord(c) <= 0x9F]
    assert not bad, f"raw control characters leaked: {bad!r}"


def _evil_file(tmp_path: Path) -> str:
    project = Project(
        id="p",
        name=_EVIL,
        start_date=date(2026, 3, 2),
        tasks=[
            Task(id="T1" + _EVIL, name=_EVIL, duration=timedelta(days=2)),
            Task(id="T2", name="ok", duration=timedelta(days=1)),
        ],
        dependencies=[Dependency(predecessor_id="T1" + _EVIL, successor_id="T2")],
        calendar=Calendar(),
    )
    path = tmp_path / "evil.json"
    path.write_text(project.to_json())
    return str(path)


def test_schedule_human_output_escapes_control_characters(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(sys, "argv", ["trueppm-scheduler", "schedule", _evil_file(tmp_path)])
    main()
    out = capsys.readouterr().out
    _assert_terminal_safe(out)
    assert "\\x1b]0;PWNED\\x07\\x1b[2J\\x9b8m\\x7f" in out


def test_monte_carlo_human_output_escapes_control_characters(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(
        sys, "argv", ["trueppm-scheduler", "monte-carlo", _evil_file(tmp_path), "--runs", "10"]
    )
    main()
    _assert_terminal_safe(capsys.readouterr().out)


def test_schedule_json_output_is_unchanged_by_escaping(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(
        sys, "argv", ["trueppm-scheduler", "schedule", _evil_file(tmp_path), "--json"]
    )
    main()
    assert json.loads(capsys.readouterr().out)["tasks"][0]["name"] == _EVIL


def test_schedule_error_path_escapes_control_characters(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    def boom(_project: object) -> object:
        raise RuntimeError("bad \x1b[2J task \x9b")

    monkeypatch.setattr("trueppm_scheduler.cli.schedule", boom)
    monkeypatch.setattr(sys, "argv", ["trueppm-scheduler", "schedule", _fs_chain_file(tmp_path)])
    with pytest.raises(SystemExit):
        main()
    err = capsys.readouterr().err
    _assert_terminal_safe(err)
    assert "bad \\x1b[2J task \\x9b" in err


def test_invalid_file_error_escapes_control_characters(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "bad.json"
    path.write_text("{}")

    def boom(_text: str) -> object:
        raise ValueError("oops \x1b]0;X\x07")

    monkeypatch.setattr(Project, "from_json", staticmethod(boom))
    monkeypatch.setattr(sys, "argv", ["trueppm-scheduler", "schedule", str(path)])
    with pytest.raises(SystemExit):
        main()
    _assert_terminal_safe(capsys.readouterr().err)


_SPOOF_CODEPOINTS = (0x202A, 0x202E, 0x2066, 0x2069, 0x200B, 0x200F, 0x2028, 0x2029, 0xFEFF)


def test_display_escapes_bidi_and_zero_width_characters() -> None:
    from trueppm_scheduler.cli import _display

    raw = "a" + "b".join(chr(c) for c in _SPOOF_CODEPOINTS) + "c"
    out = _display(raw)
    assert not any(chr(c) in out for c in _SPOOF_CODEPOINTS)
    for c in _SPOOF_CODEPOINTS:
        assert f"\\u{c:04x}" in out


def test_display_escapes_lone_surrogates() -> None:
    from trueppm_scheduler.cli import _display

    out = _display("a\ud800b\udfffc")
    assert out == "a\\ud800b\\udfffc"
    out.encode("utf-8")  # must be encodable


def test_schedule_survives_lone_surrogate_and_bidi_names(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    path = tmp_path / "s.json"
    path.write_text(
        '{"id":"p","name":"a\\ud800b\\u202e","start_date":"2026-03-02",'
        '"tasks":[{"id":"T","name":"x\\u2066y","duration":86400}]}'
    )
    monkeypatch.setattr(sys, "argv", ["trueppm-scheduler", "schedule", str(path)])
    main()
    out = capsys.readouterr().out
    out.encode("utf-8")
    assert "\u202e" not in out and "\u2066" not in out


def test_display_escapes_tag_characters_and_word_joiner() -> None:
    from trueppm_scheduler.cli import _display

    raw = "a" + chr(0xE0041) + chr(0x2060) + chr(0xAD) + chr(0x61C) + chr(0xFFF9) + "b"
    out = _display(raw)
    assert out == "a\\U000e0041\\u2060\\xad\\u061c\\ufff9b"
    out.encode("utf-8")


# --- #4794: boundary-exact kill tests for _needs_escape / _display / _make_stdout_safe ---

# Independent of the implementation: (lo, hi) inclusive ranges that must be escaped.
_ESCAPED_RANGES = (
    (0x00, 0x1F),
    (0x7F, 0x9F),
    (0xD800, 0xDFFF),
    (0x200B, 0x200F),
    (0x2028, 0x202E),
    (0x2060, 0x2064),
    (0x2066, 0x2069),
    (0xFFF9, 0xFFFB),
    (0xE0000, 0xE007F),
)
_ESCAPED_SINGLES = (0x00AD, 0x061C, 0x180E, 0xFEFF)


def _expected_escape(cp: int) -> bool:
    return cp in _ESCAPED_SINGLES or any(lo <= cp <= hi for lo, hi in _ESCAPED_RANGES)


def _boundary_codepoints() -> list[int]:
    pts: set[int] = set()
    for lo, hi in _ESCAPED_RANGES:
        pts.update((lo - 1, lo, lo + 1, hi - 1, hi, hi + 1))
    for cp in _ESCAPED_SINGLES:
        pts.update((cp - 1, cp, cp + 1))
    return sorted(p for p in pts if p >= 0)


@pytest.mark.parametrize("cp", _boundary_codepoints(), ids=lambda cp: f"U+{cp:04X}")
def test_needs_escape_boundaries_are_exact(cp: int) -> None:
    from trueppm_scheduler.cli import _needs_escape

    assert _needs_escape(cp) is _expected_escape(cp)


def test_needs_escape_leaves_ordinary_text_alone() -> None:
    from trueppm_scheduler.cli import _needs_escape

    for ch in "aZ 09~é€😀\u2010\u2027\u202f\u2065\u206a":
        assert _needs_escape(ord(ch)) is False


@pytest.mark.parametrize(
    ("cp", "expected"),
    [
        (0x00, "\\x00"),
        (0x1F, "\\x1f"),
        (0x7F, "\\x7f"),
        (0x9F, "\\x9f"),
        (0xAD, "\\xad"),
        (0x61C, "\\u061c"),
        (0xD800, "\\ud800"),
        (0xFEFF, "\\ufeff"),
        (0xFFFB, "\\ufffb"),
        (0xE0000, "\\U000e0000"),
        (0xE007F, "\\U000e007f"),
    ],
)
def test_display_escape_width_and_case(cp: int, expected: str) -> None:
    from trueppm_scheduler.cli import _display

    assert _display(chr(cp)) == expected


def test_display_converts_with_str_and_keeps_printable_text() -> None:
    from trueppm_scheduler.cli import _display

    assert _display(ValueError("bad\x1b[2Jx")) == "bad\\x1b[2Jx"
    assert _display(12) == "12"
    assert _display("é€😀 ok") == "é€😀 ok"


def test_make_stdout_safe_reconfigures_both_streams_with_replace(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from trueppm_scheduler.cli import _make_stdout_safe

    calls: list[tuple[str, dict[str, object]]] = []

    class _Stream:
        def __init__(self, name: str) -> None:
            self.name = name

        def reconfigure(self, **kwargs: object) -> None:
            calls.append((self.name, kwargs))

    monkeypatch.setattr(sys, "stdout", _Stream("out"))
    monkeypatch.setattr(sys, "stderr", _Stream("err"))
    _make_stdout_safe()
    assert calls == [("out", {"errors": "replace"}), ("err", {"errors": "replace"})]


def test_make_stdout_safe_skips_streams_without_reconfigure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from trueppm_scheduler.cli import _make_stdout_safe

    class _NoReconfigure:
        pass

    seen: list[dict[str, object]] = []

    class _Has:
        def reconfigure(self, **kwargs: object) -> None:
            seen.append(kwargs)

    monkeypatch.setattr(sys, "stdout", _NoReconfigure())
    monkeypatch.setattr(sys, "stderr", _Has())
    _make_stdout_safe()  # must not raise on the stream with no reconfigure
    assert seen == [{"errors": "replace"}]


def test_load_project_error_lines_are_exact(
    tmp_path: Path, capsys: pytest.CaptureFixture[str]
) -> None:
    from trueppm_scheduler.cli import _load_project

    missing = str(tmp_path / "nope.json")
    with pytest.raises(SystemExit) as exc:
        _load_project(missing)
    assert exc.value.code == 1
    err = capsys.readouterr().err
    assert err == (
        f"error: cannot read {missing!r}: [Errno 2] No such file or directory: {missing!r}\n"
    )
    assert capsys.readouterr().out == ""

    bad = tmp_path / "bad.json"
    bad.write_text("[]")
    with pytest.raises(SystemExit) as exc:
        _load_project(str(bad))
    assert exc.value.code == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    with pytest.raises((KeyError, ValueError)) as inner:
        Project.from_json("[]")
    assert captured.err == f"error: invalid project file: {inner.value}\n"


def test_help_shows_a_sample_project_file_and_the_seconds_unit(
    capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    with pytest.raises(SystemExit):
        _run(["--help"], monkeypatch)
    out = capsys.readouterr().out
    assert '"start_date": "2026-01-05"' in out
    assert "SECONDS, not days" in out
    assert "432000" in out


@pytest.mark.parametrize("command", ["schedule", "monte-carlo"])
def test_subcommand_help_gives_the_seconds_unit_and_the_sample_file(
    command: str, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    with pytest.raises(SystemExit):
        _run([command, "--help"], monkeypatch)
    out = capsys.readouterr().out
    assert "durations in seconds" in " ".join(out.split())
    assert '"start_date": "2026-01-05"' in out
    assert "SECONDS, not days" in out


def test_a_duration_given_in_days_is_refused_and_the_message_says_seconds(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    path = tmp_path / "days.json"
    path.write_text(
        '{"id": "p", "name": "p", "start_date": "2026-01-05", '
        '"tasks": [{"id": "a", "name": "a", "duration": 20}]}'
    )
    with pytest.raises(SystemExit):
        _run(["schedule", str(path)], monkeypatch)
    err = capsys.readouterr().err
    assert "whole number of days" in err
    assert "is a number of seconds" in err and "1728000" in err


@pytest.mark.parametrize("estimate", [(12, 12, 12), (10, 10, 11)])
def test_monte_carlo_collapse_later_than_cpm_does_not_claim_the_cpm_finish(
    estimate: tuple[int, int, int],
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    monkeypatch,
) -> None:
    opt, ml, pess = (timedelta(days=d) for d in estimate)
    task = Task(
        id="a",
        name="A",
        duration=timedelta(days=10),
        optimistic_duration=opt,
        most_likely_duration=ml,
        pessimistic_duration=pess,
    )
    path = tmp_path / "late.json"
    path.write_text(
        Project(id="p6", name="Late", start_date=date(2026, 1, 5), tasks=[task]).to_json()
    )
    _run(["monte-carlo", "--runs", "500", "--seed", "1", str(path)], monkeypatch)
    out = capsys.readouterr().out
    flat = " ".join(out.split())  # the note is wrapped
    assert "That is not the deterministic CPM finish (2026-01-16)" in flat
    assert "collapsed" not in flat
    assert "moves the finish" not in flat


def test_monte_carlo_collapse_counts_velocity_sampled_tasks_as_uncertain(
    tmp_path: Path, capsys: pytest.CaptureFixture[str], monkeypatch
) -> None:
    project = Project(
        id="p7",
        name="Velocity",
        start_date=date(2026, 1, 5),
        velocity_samples=[10.0, 20.0, 30.0],
        sprint_length_days=10,
        tasks=[
            Task(id="a", name="A", duration=timedelta(days=60)),
            Task(
                id="s",
                name="S",
                duration=timedelta(days=1),
                delivery_mode=DeliveryMode.SCRUM,
                story_points=20,
            ),
        ],
    )
    path = tmp_path / "velocity.json"
    path.write_text(project.to_json())
    _run(["monte-carlo", "--runs", "500", "--seed", "1", str(path)], monkeypatch)
    out = capsys.readouterr().out
    assert "even though 1 task is sampled from velocity history" in " ".join(out.split())
    assert "no uncertainty" not in out


# ---------------------------------------------------------------------------
# Notes under the Monte Carlo summary, and help text (#5571)
# ---------------------------------------------------------------------------


def _note(capsys: pytest.CaptureFixture[str]) -> str:
    """The printed note with its wrapping undone."""
    return " ".join(capsys.readouterr().out.split())


def _collapse_project(tasks: list[Task], **kwargs: object) -> Project:
    return Project(id="p", name="p", start_date=date(2026, 3, 2), tasks=tasks, **kwargs)  # type: ignore[arg-type]


def _estimated(tid: str) -> Task:
    day = timedelta(days=1)
    return Task(
        id=tid,
        name=tid,
        duration=day,
        optimistic_duration=day,
        most_likely_duration=day,
        pessimistic_duration=day,
    )


def _story(tid: str) -> Task:
    return Task(
        id=tid,
        name=tid,
        duration=timedelta(days=1),
        delivery_mode=DeliveryMode.SCRUM,
        story_points=5,
    )


def test_collapse_off_the_cpm_finish_names_both_dates(capsys: pytest.CaptureFixture[str]) -> None:
    _explain_collapse(_collapse_project([]), date(2026, 3, 6), date(2026, 3, 4))
    assert _note(capsys) == (
        "Every run finished on the same date, 2026-03-06. That is not the deterministic CPM "
        "finish (2026-03-04), which takes each task at its planned duration."
    )


@pytest.mark.parametrize(
    ("tasks", "count_and_cause"),
    [
        ([_estimated("a")], "1 task carries a three-point estimate"),
        ([_estimated("a"), _estimated("b")], "2 tasks carry a three-point estimate"),
        ([_story("a")], "1 task is sampled from velocity history or a three-point estimate"),
        (
            [_story("a"), _story("b")],
            "2 tasks are sampled from velocity history or a three-point estimate",
        ),
    ],
)
def test_collapse_counts_the_uncertain_tasks(
    capsys: pytest.CaptureFixture[str], tasks: list[Task], count_and_cause: str
) -> None:
    project = _collapse_project(tasks, velocity_samples=[10, 12], sprint_length_days=10)
    _explain_collapse(project, date(2026, 3, 4), date(2026, 3, 4))
    assert _note(capsys) == (
        f"Every run finished on the same date even though {count_and_cause}: none of that "
        "work moves the finish (for example it has float, its samples do not exceed its "
        "duration, or it is complete), so the simulation collapsed onto the deterministic "
        "CPM finish."
    )


@pytest.mark.parametrize("field", ["optimistic_duration", "pessimistic_duration"])
def test_a_partial_three_point_estimate_does_not_count(field: str) -> None:
    task = Task(id="a", name="a", duration=timedelta(days=1))
    setattr(task, field, timedelta(days=1))
    assert _has_three_point_estimate(task) is False


def test_note_wraps_at_80_columns_and_keeps_hyphenated_words_whole(
    capsys: pytest.CaptureFixture[str],
) -> None:
    _print_note("a" * 66 + " three-point")
    assert capsys.readouterr().out == f"\n  {'a' * 66}\n  three-point\n"
    # 2 indent + 70 + space + 6 = 79 columns, one past the wrap width.
    _print_note("a" * 70 + " bbbbbb")
    assert capsys.readouterr().out == f"\n  {'a' * 70}\n  bbbbbb\n"


def test_a_p50_past_the_cpm_finish_is_labeled_as_no_commitment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    twelve = timedelta(days=12)
    task = Task(
        id="a",
        name="a",
        duration=timedelta(days=10),
        optimistic_duration=twelve,
        most_likely_duration=twelve,
        pessimistic_duration=twelve,
    )
    path = tmp_path / "late.json"
    path.write_text(_collapse_project([task]).to_json())
    monkeypatch.setattr(sys, "argv", ["trueppm-scheduler", "monte-carlo", str(path)])
    main()
    lines = capsys.readouterr().out.splitlines()
    p50 = next(line for line in lines if line.startswith("  P50 (median):"))
    assert p50.endswith("   midpoint — later than the CPM finish, not a commitment")


@pytest.mark.parametrize("command", [[], ["schedule"], ["monte-carlo"]])
def test_help_keeps_the_example_project_file_line_for_line(
    command: list[str], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setattr(sys, "argv", ["trueppm-scheduler", *command, "--help"])
    with pytest.raises(SystemExit):
        main()
    assert (
        "project file (JSON), minimal example:\n"
        "\n"
        '  {"id": "p", "name": "Demo", "start_date": "2026-01-05",\n'
        '   "tasks": [{"id": "a", "name": "Design", "duration": 432000},\n'
    ) in capsys.readouterr().out


# Judged equivalent among the #5571 survivors: ``_display``'s ``< 0x100`` and
# ``< 0x10000`` boundaries (neither code point needs escaping, so the branch is not
# reached), ``_load_project``'s ``"UTF-8-SIG"`` (codec names ignore case) and
# ``_print_note``'s ``break_on_hyphens=None`` (falsy, same as ``False``).
