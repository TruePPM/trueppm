#!/usr/bin/env python3
"""Run the API's mutation tests so that a run which cannot be scored says why (#5533).

Usage::

    python scripts/run_mutation.py --budget 3000   # cwd: packages/api
    python scripts/run_mutation.py --self-test

Exit 0: ``mutmut run`` finished, so ``check_mutation_score.py`` can judge it.
Exit 2: it did not (budget reached, or mutmut failed). There is no score to read.

It adds four things to a bare ``mutmut run --max-children=1``:

**The test database, built first.** The 180 s per-test limit (``pyproject.toml``)
also covers session fixtures, so on a slow runner the first test timed out while
migrating and the run reported only that mutmut failed (#5643). One database test
builds it beforehand under its own, longer limit, and a failure there says so. The
time it takes comes out of ``--budget``.

**One test database.** ``--reuse-db`` makes pytest-django skip its teardown, which
is also what restores Django's database NAME. mutmut runs pytest several times in
one process (stats, clean tests, forced fail) and then forks a child per mutant, so
without a fixed test name Django prefixes the already prefixed name each time:
``test_x``, ``test_test_x``, and so on, each migrated from nothing. The last one
falls to the first mutants that touch the database. Each was killed at its timeout
while migrating and counted as a detected mutant, until a migration got through: 4
or 5 mutants in the runs that finished, 35 and 94 in one that reached the job limit
and one canceled just short of it.
``TRUEPPM_TEST_DB`` fixes the name (``settings/dev.py``).

The named database is kept between runs and migrated forward, as ``--reuse-db``
always did. After a migration is edited or a branch is switched it can be ahead of
the tree: the stats pass then fails, this exits 2, and dropping the database is the
fix. CI starts each job with an empty server.

**A budget inside the CI job's limit.** When GitLab ends a job at its limit, mutmut
dies while rewriting its results file, and the log ends in a JSONDecodeError that
names nothing. Here mutmut gets SIGINT, its graceful stop, and the message says how
far it got.

**The mutants that timed out, by name.** A timeout counts as a kill, so a new name
in that list is the first thing to look at. The duration of every mutant stays in
``mutants/**/*.meta``, which CI keeps as an artifact.
"""

from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
import signal
import statistics
import subprocess
import sys
import tempfile
import time
from collections.abc import Sequence
from pathlib import Path

MUTMUT = ("mutmut", "run", "--max-children=1")
TEST_DB_VAR = "TRUEPPM_TEST_DB"
DEFAULT_TEST_DB = "test_trueppm_mutation"
# A cold build takes 20 to 70 s locally and about 90 s on a normal CI runner.
DB_SETUP_LIMIT = 600.0
# --timeout=0 turns off the per-test limit; DB_SETUP_LIMIT bounds the whole process.
DB_SETUP = (
    sys.executable,
    "-m",
    "pytest",
    "tests/mutation_db_setup.py",
    "--reuse-db",
    "--timeout=0",
    "--no-cov",
)
# The exit codes mutmut 3.10.0 reports as "timeout" (mutmut.stats.status_by_exit_code).
TIMEOUT_CODES = frozenset({-24, 24, 36, 152, 255})


def child_env() -> dict[str, str]:
    """Return the environment for mutmut, with the test database name fixed."""
    env = dict(os.environ)
    if not env.get(TEST_DB_VAR):
        env[TEST_DB_VAR] = DEFAULT_TEST_DB
    return env


def describe(mutants_dir: Path) -> str:
    """Summarize the ``.meta`` files: progress, pace, and the mutants that timed out.

    Never raises on a damaged file. This is read after a stop that can interrupt
    mutmut in the middle of a write, and the reason for the stop must still print.
    """
    codes: dict[str, int | None] = {}
    durations: dict[str, float] = {}
    notes: list[str] = []
    for path in sorted(mutants_dir.rglob("*.meta")):
        try:
            meta = json.loads(path.read_text("utf-8"))
            codes.update(meta["exit_code_by_key"])
            durations.update(meta["durations_by_key"])
        except (OSError, ValueError, KeyError, TypeError) as exc:
            notes.append(f"  {path.name} is unreadable ({type(exc).__name__})")
    checked = sum(code is not None for code in codes.values())
    lines = [f"  {checked} of {len(codes)} mutants have a verdict"]
    if durations:
        lines.append(f"  median {statistics.median(durations.values()):.2f}s per mutant")
    timed_out = [name for name, code in codes.items() if code in TIMEOUT_CODES]
    lines.append(f"  {len(timed_out)} timed out")
    lines += [f"    {name} ({durations.get(name, 0.0):.1f}s)" for name in timed_out]
    return "\n".join(lines + notes)


def build_database(command: Sequence[str], limit: float) -> int:
    """Run the database-building test under its own limit; 0 on success, else 2."""
    env = child_env()
    try:
        status = subprocess.run(command, env=env, timeout=limit, check=False).returncode
    except subprocess.TimeoutExpired:
        cause = f"did not finish within its {limit:.0f}s limit"
    else:
        if status == 0:
            return 0
        cause = f"failed with exit status {status}; see its output above"
    print(
        f"NOT MEASURED: building the test database {env[TEST_DB_VAR]} {cause}.\n"
        "  `mutmut run` was not started, so no mutant was tested. A slow or unreachable\n"
        "  database host does this; so does a kept database that is ahead of the tree\n"
        "  (drop it and run again).",
        file=sys.stderr,
        flush=True,
    )
    return 2


def run(command: Sequence[str], budget: float | None, grace: float, mutants_dir: Path) -> int:
    """Run ``command`` for at most ``budget`` seconds and map the outcome to 0 or 2.

    The status after a budget stop is ignored on purpose: mutmut exits 0 when it is
    interrupted, which would read as a finished run.
    """
    env = child_env()
    print(f"test database: {env[TEST_DB_VAR]} (kept between runs)", flush=True)
    process = subprocess.Popen(command, env=env)
    try:
        status = process.wait(timeout=budget)
    except subprocess.TimeoutExpired:
        process.send_signal(signal.SIGINT)
        try:
            process.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        reason = (
            f"NOT MEASURED: `mutmut run` was stopped at its {budget:.0f}s budget, before the "
            "job limit.\n"
            "  A partial run is not scored. Compare the pace and the timeouts below with a "
            "passing run:\n"
            "  a slow median means a slow host, many timeouts mean a stall."
        )
    else:
        if status == 0:
            print(f"mutmut run finished\n{describe(mutants_dir)}", flush=True)
            return 0
        # Survivors do not make mutmut fail, so this is a crash, for example the
        # stats pass meeting a failing test (#3216).
        reason = (
            f"NOT MEASURED: `mutmut run` failed with exit status {status}; see its output above.\n"
            f"  If its tests failed on the schema, the kept test database is stale: drop "
            f"{env[TEST_DB_VAR]} and run again."
        )
    print(f"{reason}\n{describe(mutants_dir)}", file=sys.stderr, flush=True)
    return 2


def _self_test() -> int:
    """Prove that every way of not finishing exits 2 and names its cause."""
    hang = "import time; time.sleep(60)"
    graceful = f"import sys\ntry:\n    {hang}\nexcept KeyboardInterrupt:\n    sys.exit(0)"
    stubborn = f"import signal; signal.signal(signal.SIGINT, signal.SIG_IGN); {hang}"
    db_is = f"import os, sys; sys.exit(os.environ.get({TEST_DB_VAR!r}) != sys.argv[1])"
    good = json.dumps(
        {
            "exit_code_by_key": {"m_1": 1, "m_2": -24, "m_3": None},
            "durations_by_key": {"m_1": 0.5, "m_2": 15.4},
        }
    )
    budget_text = "stopped at its 2s budget"
    # name: (python code, its argv, .meta body, preset test DB, exit code, expected text)
    cases: dict[str, tuple[str, str, str, str | None, int, str]] = {
        "a finished run": ("", "", good, None, 0, "m_2 (15.4s)"),
        "a failed run": ("raise SystemExit(1)", "", good, None, 2, "exit status 1"),
        "a budget stop that exits 0": (graceful, "", good, None, 2, budget_text),
        "a budget stop that ignores SIGINT": (stubborn, "", good, None, 2, budget_text),
        "progress at a budget stop": (graceful, "", good, None, 2, "2 of 3 mutants"),
        "a results file cut off mid-write": (graceful, "", good[:40], None, 2, "unreadable"),
        "an unset test database name": (db_is, DEFAULT_TEST_DB, good, None, 0, "finished"),
        "an empty test database name": (db_is, DEFAULT_TEST_DB, good, "", 0, "finished"),
        "a preset test database name": (db_is, "test_mine", good, "test_mine", 0, "finished"),
    }
    failures = 0
    before = os.environ.get(TEST_DB_VAR)
    for name, (code, argument, meta, preset, want, text) in cases.items():
        os.environ.pop(TEST_DB_VAR, None)
        if preset is not None:
            os.environ[TEST_DB_VAR] = preset
        said = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "module.py.meta").write_text(meta, "utf-8")
            with contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
                started = time.monotonic()
                got = run([sys.executable, "-c", code, argument], 2, 2, Path(tmp))
                took = time.monotonic() - started
        # 2 s of budget and 2 s of grace. Longer means a child that ignored the
        # interrupt was waited for instead of killed, which is the job limit again.
        if got != want or text not in said.getvalue() or took > 15:
            print(
                f"SELF-TEST FAILED: {name}: exit {got} after {took:.0f}s, "
                f"expected {want} and {text!r} within 15s"
            )
            print(said.getvalue())
            failures += 1
    setup_cases: dict[str, tuple[str, int, str]] = {
        "a database that builds": ("", 0, ""),
        "a database build that fails": ("raise SystemExit(1)", 2, "exit status 1"),
        "a database build that hangs": (hang, 2, "did not finish within its 2s limit"),
    }
    for name, (code, want, text) in setup_cases.items():
        said = io.StringIO()
        with contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
            got = build_database([sys.executable, "-c", code], 2)
        if got != want or text not in said.getvalue():
            print(f"SELF-TEST FAILED: {name}: exit {got}, expected {want} and {text!r}")
            print(said.getvalue())
            failures += 1
    os.environ.pop(TEST_DB_VAR, None)
    if before is not None:
        os.environ[TEST_DB_VAR] = before
    if not failures:
        print(f"SELF-TEST OK: all {len(cases) + len(setup_cases)} cases passed.")
    return 1 if failures else 0


def main(argv: list[str] | None = None) -> int:
    """CLI entry point. Returns the process exit code."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--budget",
        type=float,
        help="stop mutmut after this many seconds (default: no limit)",
    )
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        return _self_test()
    started = time.monotonic()
    if build_database(DB_SETUP, DB_SETUP_LIMIT):
        return 2
    took = time.monotonic() - started
    print(f"test database ready after {took:.0f}s", flush=True)
    budget = None if args.budget is None else max(args.budget - took, 0.0)
    return run(MUTMUT, budget, 60, Path("mutants"))


if __name__ == "__main__":
    raise SystemExit(main())
