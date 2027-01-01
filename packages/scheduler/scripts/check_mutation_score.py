#!/usr/bin/env python3
"""Compute and gate the scheduler's mutation score.

``mutmut export-cicd-stats`` writes ``mutants/mutmut-cicd-stats.json`` with the
per-verdict mutant counts. This script turns those counts into a single mutation
score and exits non-zero if the score drops below the configured floor.

The score deliberately excludes ``no_tests`` and ``skipped`` mutants. A mutant on
a line no test covers is a *coverage* gap, not an assertion-strength gap, which is
the only thing the score is here to measure.

That exclusion alone leaves a hole (#5032): deleting or skipping the test that
covers a function turns its mutants from ``killed`` into ``no_tests``, which leaves
the score unchanged or higher, and the repo-wide line-coverage gate cannot see a
loss confined to the three measured files. So a second, separate gate caps the
**share of mutants no test reached** (``no_tests / every mutant that was
generated and checked``). It is a ceiling, not a change to the score's
denominator, because folding ``no_tests`` into the denominator would silently
restate what the floor means (``MUTATION_MIN`` is calibrated on a score that
excludes them, and restating it is #3721's decision). The ceiling defaults to
``DEFAULT_MAX_NO_TESTS_SHARE`` (5%); every nightly artifact read on 2026-11-15
had ``no_tests: 0``, so the default leaves headroom for a small helper without
letting a deleted test file through. Like the floor, it only gates when
``--min`` is above 0.

Usage::

    python scripts/check_mutation_score.py mutants/mutmut-cicd-stats.json
    python scripts/check_mutation_score.py --self-test

THE EXIT-CODE CONTRACT (#3216)
------------------------------

Three outcomes, and the distinction between the last two is the whole point:

====  ============================================================
exit  meaning
====  ============================================================
0     measured, and at or above the floor — or ``--min <= 0``,
      where no floor was requested and nothing was being gated
1     **measured, and below the floor** — a real regression
2     **could not be measured** — the stats file is missing,
      unparseable, not a JSON object, or carries zero scoreable
      mutants while a floor was requested
====  ============================================================

Exit 2 is fail-closed and it is not theoretical. Before #3216, a stats file with
no killed and no survived mutants returned 0 at any floor, printing "no scoreable
mutants — nothing to gate". That is the #3172 shape: a green that means "never
measured" is indistinguishable from a green that means "measured and healthy".

It fired. ``scheduler:mutation`` measured **nothing on thirteen consecutive
nightlies**, 2026-08-18 through 2026-08-30, and every one of them was green.
mutmut's stats pass runs the suite once before mutating anything; a test added in
#2837 read ``CHANGELOG.md`` off the package root, that file was not in
``[tool.mutmut] also_copy``, the run died with ``failed to collect stats``, the
job's ``|| true`` swallowed it, and ``export-cicd-stats`` wrote
``{"killed": 0, "survived": 0}``. Every mutant in the artifact read ``not
checked``. Nothing anywhere said so.

The counter-argument weighed and rejected: an empty run *can* be a legitimate
transient (mutmut crashed, the run was cut short), and failing on one reds a
schedule nobody can act on. Two things decide it against. A transient is not what
this repo produced — it produced a thirteen-day silent regression that exit 0
concealed for its entire duration. And exit 2 is precisely actionable: it says
the floor could not be evaluated, which is a different instruction from exit 1's
"the floor was evaluated and you are under it".

``--min <= 0`` keeps exit 0 on an empty run, because there a floor was never
requested and there is nothing to fail closed *on*.

WHY --self-test EXISTS
----------------------

It runs this script — the real one, as a subprocess, so what it observes is the
exit code the CI job would see — against fixture stats files and asserts it still
both accepts and *rejects*. ``tests/test_mutation_score.py`` covers the same
ground, but it runs in a different job and therefore a different image, which is
precisely what made the #3172 test suite evidence about nothing (#3194/#3195).
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

DEFAULT_STATS_PATH = Path("mutants") / "mutmut-cicd-stats.json"

# Ceiling on the share of mutants no test reached (#5032). Observed: 0 on every
# nightly read on 2026-11-15, so 5% is headroom for a small uncovered helper, not a
# target to grow into.
DEFAULT_MAX_NO_TESTS_SHARE = 0.05


def compute_score(stats: dict[str, int]) -> float | None:
    """Return the mutation score in ``[0, 1]``, or ``None`` if nothing was scored.

    Args:
        stats: The counts emitted by ``mutmut export-cicd-stats`` (keys such as
            ``killed``, ``survived``, ``timeout``, ``suspicious``, ``segfault``,
            ``no_tests``, ``skipped``).

    Returns:
        ``detected / considered`` where ``detected`` is killed + timeout (a mutant
        that hangs the suite is caught by the per-mutant timeout, so it counts as
        killed) and ``considered`` is every mutant that actually ran and had a
        chance to be killed. ``suspicious`` and ``segfault`` are counted as *not*
        detected — they are ambiguous outcomes, so scoring them conservatively
        keeps the number honest. Returns ``None`` when no mutant was scoreable
        (empty run). ``None`` is "nothing was measured", which is a different fact
        from "everything survived" and from "everything was killed"; :func:`main`
        turns it into exit 2 whenever a floor was requested (#3216).
    """
    killed = stats.get("killed", 0)
    timeout = stats.get("timeout", 0)
    survived = stats.get("survived", 0)
    suspicious = stats.get("suspicious", 0)
    segfault = stats.get("segfault", 0)

    detected = killed + timeout
    considered = detected + survived + suspicious + segfault
    if considered == 0:
        return None
    return detected / considered


def compute_no_tests_share(stats: dict[str, int]) -> float | None:
    """Return the share of checked mutants that no test reached, or ``None``.

    Args:
        stats: The counts emitted by ``mutmut export-cicd-stats``.

    Returns:
        ``no_tests / (every scored mutant + no_tests)``, in ``[0, 1]``. ``skipped``
        mutants are left out of both sides: they were never run, so they say
        nothing about coverage. ``None`` when nothing was checked at all, which
        :func:`main` already reports as "not measured" before this is consulted.
    """
    no_tests = stats.get("no_tests", 0)
    considered = (
        stats.get("killed", 0)
        + stats.get("timeout", 0)
        + stats.get("survived", 0)
        + stats.get("suspicious", 0)
        + stats.get("segfault", 0)
    )
    total = considered + no_tests
    if total == 0:
        return None
    return no_tests / total


# Mutant names under this prefix are the engine/ core (#2468); everything else is the
# beachhead (models.py, derive.py, cli.py). mutmut names a mutant
# ``<module path>.<mangled function>__mutmut_<n>``.
ENGINE_PREFIX = "trueppm_scheduler.engine."
BEACHHEAD_LABEL = "beachhead: models.py, derive.py, cli.py"

# `mutmut results --all true` prints one `<name>: <status>` line per mutant, in
# mutmut's own words. Statuses not listed here (`not checked`, `caught by type check`,
# `check was interrupted by user`) are in neither side of the score, the same as
# `export-cicd-stats` scoring.
_STATUS_KEYS = {
    "killed": "killed",
    "timeout": "timeout",
    "survived": "survived",
    "suspicious": "suspicious",
    "segfault": "segfault",
    "no tests": "no_tests",
    "skipped": "skipped",
}


def split_results(text: str) -> tuple[dict[str, int], dict[str, int]]:
    """Split ``mutmut results --all true`` output into (beachhead, engine) counts.

    Why a second input at all: ``export-cicd-stats`` writes one aggregate, so a floor
    on it cannot tell the engine core's score from the beachhead's. The two gated
    scopes carry separate floors (#4687): the beachhead's ``MUTATION_MIN`` was calibrated
    on a beachhead-only record (#3721) and must not silently change meaning when the
    engine's mutants join the pool, and a few dozen new engine survivors would vanish
    inside the ~3,300 beachhead mutants of one blended number.

    Args:
        text: The command's stdout. Lines that are not ``<name>: <status>`` are
            ignored, so mutmut's progress output does not need stripping.

    Returns:
        Two dicts of per-verdict counts in the ``export-cicd-stats`` key spelling.
    """
    beachhead: dict[str, int] = {}
    engine: dict[str, int] = {}
    for raw in text.splitlines():
        name, sep, status = raw.strip().rpartition(": ")
        key = _STATUS_KEYS.get(status.strip())
        if not sep or key is None or "__mutmut_" not in name:
            continue
        side = engine if name.startswith(ENGINE_PREFIX) else beachhead
        side[key] = side.get(key, 0) + 1
    return beachhead, engine


def _format_summary(
    stats: dict[str, int],
    score: float | None,
    label: str = BEACHHEAD_LABEL,
) -> str:
    lines = [
        f"Mutation testing summary ({label})",
        f"  killed:     {stats.get('killed', 0)}",
        f"  timeout:    {stats.get('timeout', 0)}  (counted as killed)",
        f"  survived:   {stats.get('survived', 0)}",
        f"  suspicious: {stats.get('suspicious', 0)}",
        f"  segfault:   {stats.get('segfault', 0)}",
        f"  no_tests:   {stats.get('no_tests', 0)}  (outside the score; share gated separately)",
        f"  skipped:    {stats.get('skipped', 0)}  (excluded)",
    ]
    if score is None:
        lines.append("  score:      n/a (no scoreable mutants)")
    else:
        lines.append(f"  score:      {score:.1%}")
    share = compute_no_tests_share(stats)
    if share is not None:
        lines.append(f"  no_tests share: {share:.1%} of checked mutants")
    return "\n".join(lines)


def _run_real_script(stats_path: Path, floor: str, extra: tuple[str, ...] = ()) -> int:
    """Invoke this script as a subprocess and return its exit code.

    A subprocess rather than a call to :func:`main` because it is the exact
    command ``scheduler:mutation`` runs, so what the self-test observes is the
    exit code CI observes — including any future path that exits the interpreter
    rather than returning, which an in-process call would swallow or die on.
    """
    # The job exports MUTATION_ENGINE_MIN (and may export the other knobs); a case
    # that passes no --engine-min must not inherit the real floor, or every
    # aggregate-only case reads "not measured" inside scheduler:mutation itself.
    env = {k: v for k, v in os.environ.items() if not k.startswith("MUTATION_")}
    completed = subprocess.run(
        [sys.executable, str(Path(__file__).resolve()), str(stats_path), "--min", floor, *extra],
        capture_output=True,
        text=True,
        env=env,
    )
    return completed.returncode


def _self_test_timeout_caps(stats_path: Path, results_path: Path) -> tuple[int, int]:
    """Timeout caps (#5447): at the cap passes, one over fails, per scope.

    Returns:
        (number of cases, exit code of the self-test so far).
    """

    def lines(n: int, module: str, status: str) -> str:
        return "".join(f"    {module}.x_f__mutmut_{i}: {status}\n" for i in range(n))

    beach = "trueppm_scheduler.models"
    eng = "trueppm_scheduler.engine.digraph"
    caps = ("--engine-min", "0.9", "--max-timeouts", "1", "--engine-max-timeouts", "2")
    capped = {
        "both scopes at their timeout caps": (1, 2, 0),
        "beachhead timeouts over the cap": (2, 2, 1),
        "engine timeouts over the cap": (1, 3, 1),
    }
    rc = 0
    for name, (beach_t, eng_t, expected) in capped.items():
        results_path.write_text(
            lines(90, beach, "killed")
            + lines(beach_t, beach + ".t", "timeout")
            + lines(20, eng, "killed")
            + lines(eng_t, eng + ".t", "timeout"),
            "utf-8",
        )
        actual = _run_real_script(stats_path, "0.95", ("--results", str(results_path), *caps))
        if actual != expected:
            print(f"SELF-TEST FAILED: {name} exited {actual}, expected {expected}", file=sys.stderr)
            rc = 1
    return len(capped), rc


def _self_test() -> int:
    """Prove the gate still rejects. A guard nobody has watched fail is not a guard.

    Both directions, and the boundary between them: ``>=`` silently becoming ``>``
    (or the comparison vanishing entirely) is the mutation that turns this into a
    gate that always passes, and only the at-floor and one-below cases catch it.
    """
    # 80 killed / 100 considered = 0.80 exactly — the at-floor case. 79/100 is one
    # mutant below it. If a single mutant does not flip the verdict, the boundary
    # is wrong.
    at_floor = {"killed": 80, "survived": 20}
    below_floor = {"killed": 79, "survived": 21}

    cases: dict[str, tuple[str, str, int]] = {
        # name: (fixture json, --min, expected exit code)
        "a score above the floor": (json.dumps({"killed": 95, "survived": 5}), "0.8", 0),
        "a score exactly at the floor": (json.dumps(at_floor), "0.8", 0),
        "a score one mutant below the floor": (json.dumps(below_floor), "0.8", 1),
        "a score far below the floor": (json.dumps({"killed": 1, "survived": 99}), "0.9", 1),
        # no_tests/skipped stay out of the score's denominator, so this run is 5/5
        # on what it scored; the no_tests share (80 of 85) is what rejects it
        # (#5032). The synthetic run from the issue: 92.6% against a 0.92 floor,
        # 46% of mutants never reached by a test.
        "a large no_tests share under a passing score": (
            json.dumps({"killed": 5, "survived": 0, "no_tests": 80, "skipped": 10}),
            "0.9",
            1,
        ),
        "the #5032 synthetic run (92.6% score, 46% no_tests)": (
            json.dumps({"killed": 1500, "survived": 120, "no_tests": 1400}),
            "0.92",
            1,
        ),
        # The ceiling's boundary: 5 of 100 is at it (passes), 6 of 100 is over.
        "no_tests exactly at the ceiling": (
            json.dumps({"killed": 95, "survived": 0, "no_tests": 5}),
            "0.9",
            0,
        ),
        "no_tests one mutant over the ceiling": (
            json.dumps({"killed": 94, "survived": 0, "no_tests": 6}),
            "0.9",
            1,
        ),
        # Report-only at floor 0, like the score.
        "a large no_tests share at floor 0 (report-only)": (
            json.dumps({"killed": 5, "survived": 0, "no_tests": 80}),
            "0",
            0,
        ),
        # THE THREE "NOT MEASURED" STATES ALL EXIT 2 (#3216). They used to
        # disagree — missing exited 2, unparseable exited 1 through an uncaught
        # JSONDecodeError, and zero-scoreable exited 0. The last of those was a
        # green meaning "never measured", and it ran for thirteen nightlies. The
        # exit code now separates "could not evaluate the floor" (2) from
        # "evaluated the floor and failed it" (1), so a reader of a red job knows
        # which of the two things to go fix.
        "an unparseable stats file": ("{ not json", "0.8", 2),
        "a stats file holding a JSON array rather than an object": ("[1, 2, 3]", "0.8", 2),
        "an empty run at a real floor": ('{"no_tests": 5}', "0.9", 2),
        # THE REGRESSION AS IT ACTUALLY SHIPPED: mutmut's stats pass died, so
        # export-cicd-stats wrote every verdict as 0 while `total` stayed at the
        # generated-mutant count. This exact body went green thirteen times.
        "the shape the 2026-08 blind nightlies wrote": (
            json.dumps({"killed": 0, "survived": 0, "total": 1120, "no_tests": 0}),
            "0.92",
            2,
        ),
        # ...but only when a floor was requested. At --min 0 nothing was being
        # gated, so there is nothing to fail closed on.
        "an empty run at floor 0": ('{"no_tests": 5}', "0", 0),
        "a terrible score at floor 0 (report-only)": (
            json.dumps({"killed": 1, "survived": 99}),
            "0",
            0,
        ),
    }

    rc = 0
    with tempfile.TemporaryDirectory() as tmp:
        stats_path = Path(tmp) / "mutmut-cicd-stats.json"
        for name, (body, floor, expected) in cases.items():
            stats_path.write_text(body, "utf-8")
            actual = _run_real_script(stats_path, floor)
            if actual != expected:
                print(
                    f"SELF-TEST FAILED: {name} exited {actual}, expected {expected}",
                    file=sys.stderr,
                )
                rc = 1

        # A stats file that was never written must not read as a pass either — an
        # absent mutmut run is the loudest "never measured" there is.
        # The ceiling is tunable: widening it admits the same file.
        stats_path.write_text(json.dumps({"killed": 5, "no_tests": 80}), "utf-8")
        widened = _run_real_script(stats_path, "0.9", ("--max-no-tests-share", "0.95"))
        if widened != 0:
            print(
                f"SELF-TEST FAILED: --max-no-tests-share 0.95 exited {widened}, expected 0",
                file=sys.stderr,
            )
            rc = 1
        # PER-SCOPE FLOORS (#4687). The aggregate below is 90 killed of 100, under a
        # 0.95 floor if it were judged blended; split, the beachhead is 90/90 and
        # the engine 0/10. Each case proves one side is judged on its own mutants.
        results_path = Path(tmp) / "mutmut-results.txt"
        stats_path.write_text(json.dumps({"killed": 90, "survived": 10}), "utf-8")

        def lines(n: int, module: str, status: str) -> str:
            return "".join(f"    {module}.x_f__mutmut_{i}: {status}\n" for i in range(n))

        beach = "trueppm_scheduler.models"
        eng = "trueppm_scheduler.engine.digraph"
        scoped: dict[str, tuple[str, tuple[str, ...], int]] = {
            "an engine scope below its floor under a passing beachhead": (
                lines(90, beach, "killed") + lines(8, eng, "killed") + lines(2, eng, "survived"),
                ("--engine-min", "0.9"),
                1,
            ),
            "an engine scope exactly at its floor": (
                lines(90, beach, "killed") + lines(9, eng, "killed") + lines(1, eng, "survived"),
                ("--engine-min", "0.9"),
                0,
            ),
            "the beachhead judged without the engine's survivors": (
                lines(90, beach, "killed") + lines(10, eng, "survived"),
                ("--engine-min", "0"),
                0,
            ),
            "an engine floor with no engine mutant in the results": (
                lines(90, beach, "killed"),
                ("--engine-min", "0.9"),
                2,
            ),
        }
        for name, (body, extra, expected) in scoped.items():
            results_path.write_text(body, "utf-8")
            actual = _run_real_script(stats_path, "0.95", ("--results", str(results_path), *extra))
            if actual != expected:
                print(
                    f"SELF-TEST FAILED: {name} exited {actual}, expected {expected}",
                    file=sys.stderr,
                )
                rc = 1
        # An engine floor that cannot be evaluated is "not measured", never a pass.
        for name, extra in {
            "an engine floor without --results": ("--engine-min", "0.9"),
            "an engine floor with a missing results file": (
                "--engine-min",
                "0.9",
                "--results",
                str(Path(tmp) / "absent.txt"),
            ),
        }.items():
            actual = _run_real_script(stats_path, "0.8", extra)
            if actual != 2:
                print(f"SELF-TEST FAILED: {name} exited {actual}, expected 2", file=sys.stderr)
                rc = 1
        # A report-only engine shard (floors 0) must still fail when it measured
        # nothing: results holding only beachhead lines, and an empty results file.
        for name, body in {
            "--require-engine-measured with only beachhead results": lines(90, beach, "killed"),
            "--require-engine-measured with an empty results file": "",
        }.items():
            results_path.write_text(body, "utf-8")
            actual = _run_real_script(
                stats_path,
                "0",
                (
                    "--results",
                    str(results_path),
                    "--engine-min",
                    "0",
                    "--require-engine-measured",
                ),
            )
            if actual != 2:
                print(f"SELF-TEST FAILED: {name} exited {actual}, expected 2", file=sys.stderr)
                rc = 1
        results_path.write_text(lines(90, beach, "killed") + lines(5, eng, "killed"), "utf-8")
        actual = _run_real_script(
            stats_path,
            "0",
            ("--results", str(results_path), "--engine-min", "0", "--require-engine-measured"),
        )
        if actual != 0:
            print(
                f"SELF-TEST FAILED: a measured engine at floor 0 exited {actual}, expected 0",
                file=sys.stderr,
            )
            rc = 1
        capped_run, capped_rc = _self_test_timeout_caps(stats_path, results_path)
        rc = rc or capped_rc
        cases_run = len(cases) + len(scoped) + capped_run + 7

        missing = _run_real_script(Path(tmp) / "nope.json", "0.8")
        if missing != 2:
            print(
                f"SELF-TEST FAILED: a missing stats file exited {missing}, expected 2",
                file=sys.stderr,
            )
            rc = 1

    if rc == 0:
        print(
            f"SELF-TEST OK: all {cases_run} cases passed "
            "(above, at, below, absent, malformed, unmeasured, uncovered)."
        )
    return rc


def main(argv: list[str] | None = None) -> int:
    """CLI entry point. Returns the process exit code."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "stats_path",
        nargs="?",
        type=Path,
        default=DEFAULT_STATS_PATH,
        help=f"Path to mutmut-cicd-stats.json (default: {DEFAULT_STATS_PATH})",
    )
    parser.add_argument(
        "--min",
        type=float,
        default=float(os.environ.get("MUTATION_MIN", "0") or "0"),
        help=(
            "Minimum acceptable mutation score in [0, 1]. Below this the check "
            "fails. Defaults to $MUTATION_MIN, or 0 (report-only) if unset."
        ),
    )
    parser.add_argument(
        "--max-no-tests-share",
        type=float,
        default=float(
            os.environ.get("MUTATION_MAX_NO_TESTS_SHARE", "") or DEFAULT_MAX_NO_TESTS_SHARE
        ),
        help=(
            "Maximum acceptable share of checked mutants no test reached, in [0, 1]. "
            "Over it the check fails, so removing coverage cannot raise the score. "
            "Defaults to $MUTATION_MAX_NO_TESTS_SHARE, or "
            f"{DEFAULT_MAX_NO_TESTS_SHARE * 100:.0f}%%. Only gates when --min is above 0."
        ),
    )
    parser.add_argument(
        "--results",
        type=Path,
        default=None,
        help=(
            "Output of `mutmut results --all true`. When given, the beachhead and the "
            "engine/ core are scored separately: --min gates the beachhead and "
            "--engine-min gates the engine core (#4687)."
        ),
    )
    parser.add_argument(
        "--engine-min",
        type=float,
        default=float(os.environ.get("MUTATION_ENGINE_MIN", "0") or "0"),
        help=(
            "Minimum mutation score for the engine/ core, in [0, 1]. Needs --results. "
            "Defaults to $MUTATION_ENGINE_MIN, or 0 (report-only) if unset."
        ),
    )
    parser.add_argument(
        "--require-engine-measured",
        action="store_true",
        help=(
            "Exit 2 when the engine/ split has no scoreable mutant, whatever the floor. "
            "Keeps a report-only engine shard (floor 0) from going green on a run that "
            "measured nothing (#3216)."
        ),
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="prove this check can still fail, then exit (reads no real stats file)",
    )
    parser.add_argument(
        "--max-timeouts",
        type=int,
        default=_env_int("MUTATION_MAX_TIMEOUTS"),
        help=(
            "Maximum timed-out mutants in the beachhead (or in the whole run without "
            "--results). A timeout counts as killed, so over the cap the check fails "
            "(#5447). Defaults to $MUTATION_MAX_TIMEOUTS, or uncapped if unset."
        ),
    )
    parser.add_argument(
        "--engine-max-timeouts",
        type=int,
        default=_env_int("MUTATION_ENGINE_MAX_TIMEOUTS"),
        help="The same cap for the engine/ core. Defaults to $MUTATION_ENGINE_MAX_TIMEOUTS.",
    )
    args = parser.parse_args(argv)

    if args.self_test:
        return _self_test()

    if not args.stats_path.exists():
        print(
            f"NOT MEASURED: stats file not found: {args.stats_path}\n"
            "  Did `mutmut export-cicd-stats` run? An absent stats file is the "
            "loudest 'never measured' there is.",
            file=sys.stderr,
        )
        return 2

    # Both failure shapes, separately: a truncated/garbage file raises out of
    # json.loads, and a valid JSON *array* or scalar parses fine and then blows up
    # on `.get` two frames away, naming a symptom instead of the cause.
    try:
        stats = json.loads(args.stats_path.read_text("utf-8"))
    except json.JSONDecodeError as exc:
        print(
            f"NOT MEASURED: {args.stats_path} is not valid JSON: {exc}\n"
            "  A stats file mutmut could not finish writing is not a passing run.",
            file=sys.stderr,
        )
        return 2
    if not isinstance(stats, dict):
        print(
            f"NOT MEASURED: {args.stats_path} holds {type(stats).__name__}, "
            "expected a JSON object of per-verdict counts.",
            file=sys.stderr,
        )
        return 2

    if args.results is None:
        if args.require_engine_measured:
            print(
                "NOT MEASURED: --require-engine-measured needs a --results file.",
                file=sys.stderr,
            )
            return 2
        if args.engine_min > 0:
            print(
                f"NOT MEASURED: an engine floor of {args.engine_min:.1%} was requested "
                "but no --results file was given, so the engine/ mutants cannot be "
                "told apart from the beachhead's in the aggregate.",
                file=sys.stderr,
            )
            return 2
        return _gate(
            stats, args.min, args.max_no_tests_share, "every mutated module", args.max_timeouts
        )

    if not args.results.exists():
        print(
            f"NOT MEASURED: results file not found: {args.results}\n"
            "  Did `mutmut results --all true` run?",
            file=sys.stderr,
        )
        return 2
    beachhead, engine = split_results(args.results.read_text("utf-8"))
    print(_format_summary(stats, compute_score(stats), "aggregate, as exported"))
    engine_unmeasured = args.require_engine_measured and compute_score(engine) is None
    if engine_unmeasured:
        print(
            "NOT MEASURED: --require-engine-measured, but the results hold no scoreable "
            f"{ENGINE_PREFIX}* mutant (stats pass killed, filter matched nothing, or "
            "empty results). A floor of 0 does not excuse a run that measured nothing.",
            file=sys.stderr,
        )
    rcs = [
        _gate(beachhead, args.min, args.max_no_tests_share, BEACHHEAD_LABEL, args.max_timeouts),
        _gate(
            engine,
            args.engine_min,
            args.max_no_tests_share,
            f"engine core: {ENGINE_PREFIX}*",
            args.engine_max_timeouts,
        ),
    ]
    # "Not measured" outranks "below the floor": it is the instruction to fix first.
    return 2 if (2 in rcs or engine_unmeasured) else max(rcs)


def _env_int(name: str) -> int | None:
    value = os.environ.get(name, "")
    return int(value) if value else None


def _gate(
    stats: dict[str, int], floor: float, max_share: float, label: str, max_timeouts: int | None
) -> int:
    """Gate one scope's counts against its floor; returns the exit-code contract."""
    score = compute_score(stats)
    print(_format_summary(stats, score, label))

    # A timeout counts as a kill, so a tighter timeout_multiplier or a slow runner
    # could raise the score without a better test (#5447). Applies at floor 0 too.
    over_cap = max_timeouts is not None and stats.get("timeout", 0) > max_timeouts
    if over_cap:
        print(
            f"FAIL ({label}): {stats.get('timeout', 0)} mutants timed out, over the cap of "
            f"{max_timeouts}. Timeouts count as killed; find out why they grew."
        )

    if floor <= 0:
        # No floor was requested, so there is nothing to fail closed on — this
        # branch is report-only whether or not anything was scoreable.
        print(f"floor ({label}): report-only (floor is 0) — not gating")
        return 1 if over_cap else 0
    if score is None:
        # FAIL CLOSED (#3216). A floor was requested and could not be evaluated.
        # Exit 2, not 1: the distinction between "measured and under" and "not
        # measured at all" is the entire finding, and collapsing them here would
        # re-lose it in the other direction.
        print(
            f"NOT MEASURED: a floor of {floor:.1%} was requested but no mutant was "
            "scoreable.\n"
            "  mutmut ran nothing, or its stats pass died before mutating. Check the "
            "job log for `failed to collect stats`, then check that every repo file "
            "the suite reads is listed in [tool.mutmut] also_copy.",
            file=sys.stderr,
        )
        return 2
    failed = over_cap
    if score < floor:
        print(f"FAIL ({label}): score {score:.1%} is below the floor {floor:.1%}")
        failed = True
    share = compute_no_tests_share(stats)
    if share is not None and share > max_share:
        print(
            f"FAIL: {share:.1%} of checked mutants were reached by no test, over the "
            f"ceiling {max_share:.1%} (#5032).\n"
            "  Those mutants are outside the score, so a deleted or skipped test "
            "would otherwise raise it. Restore the coverage, or raise "
            "MUTATION_MAX_NO_TESTS_SHARE deliberately."
        )
        failed = True
    if failed:
        return 1
    print(f"OK ({label}): score {score:.1%} meets the floor {floor:.1%}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
