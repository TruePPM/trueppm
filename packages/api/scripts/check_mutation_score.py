#!/usr/bin/env python3
"""Compute and gate the API's mutation score.

A near-byte-identical fork of ``packages/scheduler/scripts/check_mutation_score.py``
(#2282/#3216) for the API's own beachhead module (#4266: initially
``apps/projects/utilization.py``, the calendar-aware resource-utilization engine).
Kept as a separate copy, not a shared import, because each package's CI job
installs only its own package's dev extra — a shared helper would need its own
distribution to be importable from both ``packages/api`` and
``packages/scheduler`` jobs, which is more machinery than one more 250-line file.
The scheduler copy has since gained per-scope floors and timeout caps (#4687, #5447).
If the two drift in a way that matters, promote the shared logic then.

``mutmut export-cicd-stats`` writes ``mutants/mutmut-cicd-stats.json`` with the
per-verdict mutant counts. This script turns those counts into a single mutation
score and exits non-zero if the score drops below the configured floor.

The score deliberately excludes ``no_tests`` and ``skipped`` mutants. A mutant on
a line no test covers is a *coverage* gap — already the coverage gate's job — not
an assertion-strength gap, which is the only thing mutation testing is here to
measure.

That exclusion has a limit. On 2026-12-25 a third of the module's mutants were
``no_tests`` because the files testing them were not selected, and the rest was
scored as if it were the module. So the share of ``no_tests`` mutants has its own
ceiling (``DEFAULT_MAX_NO_TESTS_SHARE``), as in the scheduler copy (#5032). It is
a second gate, not a change to the score's denominator, and like the floor it
applies only when ``--min`` is above 0.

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
1     **measured, and below the floor** — a real regression — or
      over the ``no_tests`` ceiling
2     **could not be measured** — the stats file is missing,
      unparseable or not a JSON object; or, while a floor was
      requested, it carries zero scoreable mutants, some mutants
      have no verdict, or too many of them timed out (#5533)
====  ============================================================

Exit 2 is fail-closed and it is not theoretical — just not (yet) against this
script's own job. Before #3216, the *scheduler's* copy of this check returned 0
at any floor on a stats file with no killed and no survived mutants, printing
"no scoreable mutants — nothing to gate". That is the #3172 shape: a green that
means "never measured" is indistinguishable from a green that means "measured
and healthy". It fired there: ``scheduler:mutation`` measured **nothing on
thirteen consecutive nightlies**, 2026-08-18 through 2026-08-30, and every one
of them was green — a test had started reading a repo file that was not listed
in ``[tool.mutmut] also_copy``, mutmut's stats pass died inside its sandbox with
``failed to collect stats``, the job's ``|| true`` swallowed it, and
``export-cicd-stats`` wrote ``{"killed": 0, "survived": 0}``. Nothing anywhere
said so. ``api:mutation`` inherits the same fail-closed design pre-emptively —
the ``also_copy`` entry this job depends on is the API's root ``conftest.py``
(see ``[tool.mutmut]`` in ``packages/api/pyproject.toml``); the same failure
mode is reachable here if a future test starts reading a repo-root file mutmut's
sandbox does not carry.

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
both accepts and *rejects*. It runs in ``api:mutation`` itself, on the image that
scores, and in ``lint:repo-static``, which blocks a merge. The scheduler package has a
pytest file for its own copy (``tests/test_mutation_score.py``); this copy has none.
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

# A timeout counts as a kill, so a stall raises the score. Two mutants really loop
# (both in ``peak_concurrent_units``) and time out on every run; the rest is
# headroom for new ones. The four finished job logs read for #5533 had 6, 6, 7 and
# 7 timeouts, because four or five mutants were killed while migrating a database
# (see run_mutation.py), so 5 also catches that defect at the size CI saw. A faster
# host can stay under it: a local run without the fix had 2 such kills. This is a
# count, so it has to rise when the module gains a mutant that loops; the failure
# message says how to tell that from a stall.
DEFAULT_MAX_TIMEOUTS = 5

# The scheduler copy's ceiling. The module had ``no_tests: 0`` on 2026-12-25 (job
# 19313677973), so this is headroom for a small helper, not for a test file that
# stopped being selected.
DEFAULT_MAX_NO_TESTS_SHARE = 0.05

# Every count that is a verdict. The rest of ``total`` was never checked, or was
# interrupted; ``export-cicd-stats`` does not report "not checked" as a count. It
# does not report ``caught_by_type_check`` either, so enabling mutmut's type check
# would make a full run read as partial here: add the count to mutmut's export first.
VERDICT_KEYS = (
    "killed",
    "survived",
    "timeout",
    "suspicious",
    "segfault",
    "no_tests",
    "skipped",
)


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


def unreliable_reason(stats: dict[str, int], max_timeouts: int) -> str | None:
    """Return why these counts must not be scored, or ``None`` if they can be.

    Args:
        stats: The counts emitted by ``mutmut export-cicd-stats``.
        max_timeouts: The most timeouts a healthy run can have.

    Returns:
        A reason for a partial run (the score of the mutants it reached says nothing
        about the others) or for one with too many timeouts (each counts as a kill,
        so a stalled host or database would otherwise read as strong tests).
    """
    total = stats.get("total")
    if total is None:
        return "the stats have no `total`, so a partial run could not be told from a full one."
    checked = sum(stats.get(key, 0) for key in VERDICT_KEYS)
    if checked != total:
        return f"{total - checked} of {total} mutants have no verdict: the run did not finish."
    timeouts = stats.get("timeout", 0)
    if timeouts > max_timeouts:
        return (
            f"{timeouts} mutants timed out, over the limit of {max_timeouts}. A timeout counts "
            "as a kill, so this score is unreliable.\n"
            "  run_mutation.py listed them above. A run of consecutive mutants is a stall "
            "(host or database), not test strength: rerun the job.\n"
            "  A new mutant that really loops (`mutmut show <name>`) is a true kill: raise "
            "DEFAULT_MAX_TIMEOUTS in check_mutation_score.py by the number of those, in the "
            "change that added them."
        )
    return None


def no_tests_share(stats: dict[str, int]) -> float:
    """Return the share of checked mutants that no test reached, in ``[0, 1]``.

    ``skipped`` mutants are left out of both sides: they were excluded on purpose.
    """
    no_tests = stats.get("no_tests", 0)
    reached = sum(stats.get(key, 0) for key in VERDICT_KEYS if key != "skipped")
    return no_tests / reached if reached else 0.0


def _format_summary(stats: dict[str, int], score: float | None) -> str:
    lines = [
        "Mutation testing summary (API beachhead: apps/projects/utilization.py)",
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
    return "\n".join(lines)


def _run_real_script(stats_path: Path, floor: str) -> int:
    """Invoke this script as a subprocess and return its exit code.

    A subprocess rather than a call to :func:`main` because it is the exact
    command ``api:mutation`` runs, so what the self-test observes is the
    exit code CI observes — including any future path that exits the interpreter
    rather than returning, which an in-process call would swallow or die on.
    """
    completed = subprocess.run(
        [sys.executable, str(Path(__file__).resolve()), str(stats_path), "--min", floor],
        capture_output=True,
        text=True,
    )
    return completed.returncode


def _self_test() -> int:
    """Prove the gate still rejects. A guard nobody has watched fail is not a guard.

    Both directions, and the boundary between them: ``>=`` silently becoming ``>``
    (or the comparison vanishing entirely) is the mutation that turns this into a
    gate that always passes, and only the at-floor and one-below cases catch it.
    """
    # 80 killed / 100 considered = 0.80 exactly — the at-floor case. 79/100 is one
    # mutant below it. If a single mutant does not flip the verdict, the boundary
    # is wrong.
    at_floor = {"killed": 80, "survived": 20, "total": 100}
    below_floor = {"killed": 79, "survived": 21, "total": 100}
    cap = DEFAULT_MAX_TIMEOUTS

    cases: dict[str, tuple[str, str, int]] = {
        # name: (fixture json, --min, expected exit code)
        "a score above the floor": (
            json.dumps({"killed": 95, "survived": 5, "total": 100}),
            "0.8",
            0,
        ),
        "a score exactly at the floor": (json.dumps(at_floor), "0.8", 0),
        "a score one mutant below the floor": (json.dumps(below_floor), "0.8", 1),
        "a score far below the floor": (
            json.dumps({"killed": 1, "survived": 99, "total": 100}),
            "0.9",
            1,
        ),
        # no_tests/skipped are excluded from the denominator by design, so this run
        # is 90/100 on what it scored, not 90/115, and passes a 0.9 floor.
        "uncovered mutants excluded from the denominator": (
            json.dumps({"killed": 90, "survived": 10, "no_tests": 5, "skipped": 10, "total": 115}),
            "0.9",
            0,
        ),
        # THE no_tests CEILING. The score of each run below meets its floor; only
        # the share of mutants no test reached rejects it. The last is the shape of
        # nightly job 19305414304 (951 of 1039 scored, 529 not reached).
        "no_tests exactly at the ceiling": (
            json.dumps({"killed": 95, "no_tests": 5, "skipped": 7, "total": 107}),
            "0.9",
            0,
        ),
        "no_tests one mutant over the ceiling": (
            json.dumps({"killed": 94, "no_tests": 6, "skipped": 30, "total": 130}),
            "0.9",
            1,
        ),
        "a third of the module not reached": (
            json.dumps(
                {"killed": 949, "timeout": 2, "survived": 88, "no_tests": 529, "total": 1568}
            ),
            "0.9",
            1,
        ),
        # A TIMEOUT COUNTS AS A KILL (#5533), so each of these scores 100% and only
        # the limit stops it. The last is the shape of nightly job 19314402939 had
        # it finished: 37 timeouts, 35 of them mutants that were never tested.
        "timeouts at the limit": (
            json.dumps({"killed": 100 - cap, "timeout": cap, "total": 100}),
            "0.9",
            0,
        ),
        "one timeout over the limit": (
            json.dumps({"killed": 99 - cap, "timeout": cap + 1, "total": 100}),
            "0.9",
            2,
        ),
        "a block of timeouts": (
            json.dumps({"killed": 1496, "timeout": 37, "survived": 35, "total": 1568}),
            "0.928",
            2,
        ),
        # A PARTIAL RUN IS NOT SCORED, however good the part it reached looks.
        "a run that stopped before the end": (
            json.dumps({"killed": 1345, "timeout": 2, "survived": 35, "total": 1568}),
            "0.928",
            2,
        ),
        "a run with one interrupted mutant": (
            json.dumps({"killed": 99, "check_was_interrupted_by_user": 1, "total": 100}),
            "0.9",
            2,
        ),
        "counts without a total": (json.dumps({"killed": 100}), "0.9", 2),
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
        # THE REGRESSION AS IT ACTUALLY SHIPPED — on the scheduler's sibling job,
        # not this one (see the module docstring): mutmut's stats pass died, so
        # export-cicd-stats wrote every verdict as 0 while `total` stayed at the
        # generated-mutant count. This exact body went green thirteen times there.
        "the shape a dead stats pass writes": (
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
        missing = _run_real_script(Path(tmp) / "nope.json", "0.8")
        if missing != 2:
            print(
                f"SELF-TEST FAILED: a missing stats file exited {missing}, expected 2",
                file=sys.stderr,
            )
            rc = 1

    if rc == 0:
        print(
            f"SELF-TEST OK: all {len(cases) + 1} cases passed "
            "(above, at, below, absent, malformed, unmeasured, partial, timeouts, no_tests)."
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
        "--max-timeouts",
        type=int,
        default=DEFAULT_MAX_TIMEOUTS,
        help="Most timeouts a scoreable run can have (default: %(default)s).",
    )
    parser.add_argument(
        "--max-no-tests-share",
        type=float,
        default=DEFAULT_MAX_NO_TESTS_SHARE,
        help="Largest share of checked mutants that may be `no_tests` (default: %(default)s).",
    )
    parser.add_argument(
        "--self-test",
        action="store_true",
        help="prove this check can still fail, then exit (reads no real stats file)",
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

    score = compute_score(stats)
    print(_format_summary(stats, score))

    if args.min <= 0:
        # No floor was requested, so there is nothing to fail closed on — this
        # branch is report-only whether or not anything was scoreable.
        print("floor: report-only (--min/MUTATION_MIN is 0) — not gating")
        return 0
    if score is None:
        # FAIL CLOSED (#3216). A floor was requested and could not be evaluated.
        # Exit 2, not 1: the distinction between "measured and under" and "not
        # measured at all" is the entire finding, and collapsing them here would
        # re-lose it in the other direction.
        print(
            f"NOT MEASURED: a floor of {args.min:.1%} was requested but no mutant was "
            "scoreable.\n"
            "  mutmut ran nothing, or its stats pass died before mutating. Check the "
            "job log for `failed to collect stats`, then check that every repo file "
            "the suite reads is listed in [tool.mutmut] also_copy.",
            file=sys.stderr,
        )
        return 2
    reason = unreliable_reason(stats, args.max_timeouts)
    if reason is not None:
        # Before the floor, and exit 2: neither a pass nor a regression can be read
        # from counts that do not describe the whole module.
        print(f"NOT MEASURED: {reason}", file=sys.stderr)
        return 2
    share = no_tests_share(stats)
    if share > args.max_no_tests_share:
        # Exit 1, as in the scheduler copy: the run is complete, and what it shows is
        # that tests stopped reaching part of the module.
        print(
            f"FAIL: {share:.1%} of the checked mutants are `no_tests`, over the ceiling of "
            f"{args.max_no_tests_share:.1%}.\n"
            "  No test reached them, so the score describes only the rest of the module. "
            "Check that every file testing it is selected in [tool.mutmut]."
        )
        return 1
    if score < args.min:
        print(f"FAIL: score {score:.1%} is below the floor {args.min:.1%}")
        return 1
    print(f"OK: score {score:.1%} meets the floor {args.min:.1%}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
