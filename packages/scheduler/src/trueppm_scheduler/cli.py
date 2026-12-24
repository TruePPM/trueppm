"""Command-line interface for trueppm-scheduler."""

from __future__ import annotations

import argparse
import json
import sys
import textwrap
from datetime import date
from pathlib import Path

from trueppm_scheduler.engine import monte_carlo, schedule
from trueppm_scheduler.engine.montecarlo.run import DEFAULT_RUNS
from trueppm_scheduler.engine.montecarlo.sampling import _velocity_points
from trueppm_scheduler.models import Project, Task

_PROJECT_FILE_HELP = """\
project file (JSON), minimal example:

  {"id": "p", "name": "Demo", "start_date": "2026-01-05",
   "tasks": [{"id": "a", "name": "Design", "duration": 432000},
             {"id": "b", "name": "Build", "duration": 864000}],
   "dependencies": [{"predecessor_id": "a", "successor_id": "b"}]}

Durations, lags and floats are SECONDS, not days: 5 days is 432000 (5 x 86400).
"duration": 5 is five seconds and is refused. Dates are YYYY-MM-DD. The full schema
is project.schema.json in the installed package; see also the README's
"The project document JSON Schema" section.
"""

_PROJECT_ARG_HELP = "Path to project JSON file (durations in seconds; example below)"


def _needs_escape(cp: int) -> bool:
    return (
        cp < 0x20
        or 0x7F <= cp <= 0x9F  # DEL and C1 controls
        or 0xD800 <= cp <= 0xDFFF  # lone surrogates: print() cannot encode them
        or 0x200B <= cp <= 0x200F  # zero-width space/joiners, LRM, RLM
        or 0x2028 <= cp <= 0x202E  # line/paragraph separators, bidi embeddings/overrides
        or 0x2066 <= cp <= 0x2069  # bidi isolates
        or cp == 0xFEFF  # BOM / zero-width no-break space
        or 0x2060 <= cp <= 0x2064  # word joiner and invisible operators
        or cp in (0x00AD, 0x061C, 0x180E)  # soft hyphen, Arabic letter mark, Mongolian vowel sep.
        or 0xFFF9 <= cp <= 0xFFFB  # interlinear annotation anchors
        or 0xE0000 <= cp <= 0xE007F  # tag characters (invisible ASCII smuggling)
    )


def _display(value: object) -> str:
    """Make a document-derived string safe to print to a terminal.

    A project file is untrusted input, and JSON permits control characters
    inside strings. Printed raw, ESC sequences can retitle the window (OSC 0),
    clear the screen (CSI 2J), hide text (CSI 8m) or write the clipboard
    (OSC 52), and bidi or zero-width characters can reorder or hide a task
    name, spoofing the schedule a user reads (CWE-150). Escaped, with a visible
    ``\\xNN`` (code points below 0x100) or ``\\uNNNN`` form rather than U+FFFD so
    the output stays diagnosable: C0 controls (0x00-0x1F), DEL and C1 controls
    (0x7F-0x9F), lone surrogates (U+D800-U+DFFF, which would otherwise make
    ``print`` raise UnicodeEncodeError), U+200B-U+200F, U+2028-U+202E,
    U+2066-U+2069, U+FEFF, U+2060-U+2064, U+00AD, U+061C, U+180E,
    U+FFF9-U+FFFB and the tag block U+E0000-U+E007F (code points above 0xFFFF
    use ``\\UNNNNNNNN``). ZWJ and ZWNJ (U+200C/U+200D) are escaped on purpose:
    they can hide text, and the cost is that emoji ZWJ sequences and
    Persian/Indic ZWNJ text show as visible escapes in the human output. Only the human
    output needs this; ``--json`` is already escaped by ``json.dumps``.

    Args:
        value: Any value; it is converted with ``str()`` first (so exceptions
            and paths can be passed directly).

    Returns:
        The string with none of the characters above present.
    """
    return "".join(
        (
            f"\\x{ord(c):02x}"
            if ord(c) < 0x100
            else f"\\u{ord(c):04x}"
            if ord(c) < 0x10000
            else f"\\U{ord(c):08x}"
        )
        if _needs_escape(ord(c))
        else c
        for c in str(value)
    )


def _load_project(path: str) -> Project:
    try:
        raw = Path(path).read_bytes()
    except OSError as e:
        print(f"error: cannot read {_display(repr(path))}: {_display(e)}", file=sys.stderr)
        sys.exit(1)
    try:
        # JSON is UTF-8 (RFC 8259), never the locale codec; a UnicodeDecodeError
        # is a ValueError, so a non-UTF-8 file maps to the documented error.
        return Project.from_json(raw.decode("utf-8-sig"))
    except (KeyError, ValueError) as e:
        print(f"error: invalid project file: {_display(e)}", file=sys.stderr)
        sys.exit(1)


def _has_three_point_estimate(task: Task) -> bool:
    """Whether the task carries a complete optimistic/most-likely/pessimistic triple."""
    return (
        task.optimistic_duration is not None
        and task.most_likely_duration is not None
        and task.pessimistic_duration is not None
    )


def _cmd_schedule(args: argparse.Namespace) -> None:
    project = _load_project(args.project)
    try:
        result = schedule(project)
    except Exception as e:
        print(f"error: {_display(e)}", file=sys.stderr)
        sys.exit(1)

    if args.json:
        print(json.dumps(result.to_dict(), indent=2))
        return

    print(f"\nProject: {_display(project.name)}")
    print(f"Start:   {result.project_start}  Finish: {result.project_finish}")
    # The finish is the deterministic earliest-feasible date, not a commitment
    # date. Saying so here is the only chance a CLI user gets to learn it before
    # pasting the number into a status report.
    print("         (earliest feasible — run 'monte-carlo' for confidence dates)\n")
    header = f"{'ID':<20} {'Name':<30} {'ES':<12} {'EF':<12} {'LS':<12} {'LF':<12} {'TF':>4}  CP"
    print(header)
    print("-" * len(header))
    for task in result.tasks:
        cp = " *" if task.is_critical else ""
        tf = task.total_float.days
        print(
            f"{_display(task.id):<20} {_display(task.name):<30} "
            f"{task.early_start!s:<12} {task.early_finish!s:<12} "
            f"{task.late_start!s:<12} {task.late_finish!s:<12} "
            f"{tf:>4}{cp}"
        )
    # A list, not an arrow chain: ``critical_path`` holds every critical task id in
    # lexicographic-topological order, and parallel critical branches are not one
    # sequence of hand-offs.
    print(f"\nCritical path: [{', '.join(_display(t) for t in result.critical_path)}]")


def _cmd_monte_carlo(args: argparse.Namespace) -> None:
    project = _load_project(args.project)
    try:
        # The library no longer caps runs/tasks by default; a local CLI run wants
        # no cap, so we leave max_runs/max_tasks at their default of None.
        result = monte_carlo(project, runs=args.runs, seed=args.seed)
        # The deterministic finish the P50 line is compared with. monte_carlo()
        # does not return it, and the P50 caption must not claim a relation the
        # dates beside it contradict.
        cpm_finish = schedule(project).project_finish
    except Exception as e:
        print(f"error: {_display(e)}", file=sys.stderr)
        sys.exit(1)

    if args.json:
        out = result.to_dict()
        if not args.distribution:
            del out["distribution"]
        print(json.dumps(out, indent=2))
        return

    # "Later" is only true when it is: P50 equals the CPM finish when every task
    # takes exactly its duration, and an FF or SF link can even pull a run ahead.
    p50_note = "midpoint — later than the CPM finish, not a commitment"
    if result.p50 <= cpm_finish:
        p50_note = "midpoint, not a commitment"
    print(f"\nMonte Carlo — {result.runs:,} runs  ({_display(project.name)})\n")
    print(f"  P50 (median):  {result.p50}   {p50_note}")
    print(f"  P80:           {result.p80}   ← commit to this date")
    print(f"  P95:           {result.p95}   external or contractual deadlines")
    # A collapsed distribution can be a correct result, but reads as a broken
    # simulation unless it says so — the same reason the web forecast bar carries a
    # diagnostic for this case. The cause matters: a plan that carries three-point
    # estimates can still collapse, and telling its author to add estimates they
    # already wrote sends them looking in the wrong place.
    if result.p50 == result.p80 == result.p95:
        _explain_collapse(project, result.p50, cpm_finish)


def _explain_collapse(project: Project, finish: date, cpm_finish: date) -> None:
    """Say why every Monte Carlo run finished on the same date.

    "Collapsed onto the CPM finish" is only said when the dates agree: estimates
    that all exceed a task's duration (12/12/12 against 10) collapse later than it.
    """
    if finish != cpm_finish:
        _print_note(
            f"Every run finished on the same date, {finish}. That is not the "
            f"deterministic CPM finish ({cpm_finish}), which takes each task at its "
            "planned duration."
        )
        return
    estimated = {t.id for t in project.tasks if _has_three_point_estimate(t)}
    # A velocity-sampled story is uncertain without carrying any three-point estimate.
    velocity = set(_velocity_points(project))
    uncertain = len(estimated | velocity)
    if uncertain == 0:
        _print_note(
            "Every run finished on the same date: no task carries a three-point "
            "estimate, so the simulation has no uncertainty to model and collapsed "
            "onto the deterministic CPM finish."
        )
        return
    if velocity:
        subject = "task is" if uncertain == 1 else "tasks are"
        cause = f"{subject} sampled from velocity history or a three-point estimate"
    else:
        subject = "task carries" if uncertain == 1 else "tasks carry"
        cause = f"{subject} a three-point estimate"
    _print_note(
        f"Every run finished on the same date even though {uncertain} {cause}: "
        "none of that work moves the finish (for example it has float, its samples "
        "do not exceed its duration, or it is complete), so the simulation collapsed "
        "onto the deterministic CPM finish."
    )


def _print_note(text: str) -> None:
    """Print a paragraph under the summary, indented and wrapped to 80 columns."""
    # break_on_hyphens=False keeps ISO dates and "three-point" on one line.
    body = textwrap.fill(
        text, width=78, initial_indent="  ", subsequent_indent="  ", break_on_hyphens=False
    )
    print(f"\n{body}")


def _make_stdout_safe() -> None:
    """Stop an ASCII/legacy-codec stdout from crashing on the human-mode glyphs."""
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(errors="replace")


def main() -> None:
    """Run the ``trueppm-scheduler`` command-line interface.

    Builds the argument parser with its ``schedule`` and ``monte-carlo``
    subcommands, parses ``sys.argv``, and dispatches to the selected subcommand's
    handler.
    """
    _make_stdout_safe()
    parser = argparse.ArgumentParser(
        prog="trueppm-scheduler",
        description="TruePPM scheduling engine — CPM and Monte Carlo",
        epilog=_PROJECT_FILE_HELP,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest="command", required=True)

    # schedule subcommand
    p_sched = sub.add_parser(
        "schedule",
        help="Run CPM on a project JSON file",
        epilog=_PROJECT_FILE_HELP,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p_sched.add_argument("project", help=_PROJECT_ARG_HELP)
    p_sched.add_argument("--json", action="store_true", help="Output as JSON")
    p_sched.set_defaults(func=_cmd_schedule)

    # monte-carlo subcommand
    p_mc = sub.add_parser(
        "monte-carlo",
        help="Run Monte Carlo simulation",
        epilog=_PROJECT_FILE_HELP,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    p_mc.add_argument("project", help=_PROJECT_ARG_HELP)
    p_mc.add_argument(
        "--runs",
        type=int,
        default=DEFAULT_RUNS,
        help=f"Number of simulations (default: {DEFAULT_RUNS})",
    )
    p_mc.add_argument("--seed", type=int, help="RNG seed for reproducibility")
    p_mc.add_argument("--json", action="store_true", help="Output as JSON")
    p_mc.add_argument(
        "--distribution", action="store_true", help="Include full distribution in JSON output"
    )
    p_mc.set_defaults(func=_cmd_monte_carlo)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
