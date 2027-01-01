#!/usr/bin/env python3
"""Run the scheduler's mutation testing as parallel shards, and judge the merged result (#5447).

``SCOPES`` is the one place that says which mutants are run and how many CI
jobs each scope is split across. The CI file's ``parallel:`` must equal the sum
of the shard counts (``--self-test`` checks it).

``run``
    One CI shard. GitLab's ``parallel: N`` gives each job ``CI_NODE_INDEX``
    (1-based) of ``CI_NODE_TOTAL``; :func:`slot` maps that to one
    (scope, shard) pair. The shard generates the mutants (under a minute),
    sorts the scope's names, deals them round-robin so shard sizes differ by at
    most one, and passes exactly its names to ``mutmut run``, which pays the
    stats pass once. It writes ``mutants/shard-<index>.json``: the scope's full
    name list and the verdict of each of its own mutants.

``report``
    Merges every shard file and applies the floors and timeout caps through
    ``check_mutation_score.py``. Exit 2 (not measured) on a missing, duplicate
    or inconsistent shard, or on any in-scope mutant with no verdict. A partial
    run can therefore never pass the floor on the mutants it did reach.

    A scope with ``gated=False`` has no measured floor yet. It is reported in its
    own files and never changes the exit code, so it can neither dilute a gated
    score nor fail the verdict.

Exit codes follow check_mutation_score.py: 0 ok, 1 below a floor or over a cap,
2 not measured.

mutmut 3.10.0 has no per-mutant hook, and mutant names exist only once mutants
are generated, so :func:`generate_names` calls the generation steps of
``mutmut run`` in-process. ``mutmut run`` then finds the files unmodified and
does not generate them again. Those are mutmut internals: the exact pin in
pyproject.toml is what keeps them stable.
"""

from __future__ import annotations

import argparse
import fnmatch
import importlib.util
import json
import os
import re
import subprocess
import sys
import tempfile
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType


@dataclass(frozen=True)
class Scope:
    """One gated set of mutants and the number of CI jobs it is split across."""

    name: str
    patterns: tuple[str, ...]  # fnmatch globs over mutant names
    shards: int
    excludes: tuple[str, ...] = ()
    gated: bool = True  # False: reported, but no floor and never fails the verdict


# The CPM passes, measured for the first time in CI (#5377).
_PASSES = (
    "trueppm_scheduler.engine.forward.*",
    "trueppm_scheduler.engine.backward.*",
)

SCOPES: tuple[Scope, ...] = (
    Scope(
        "beachhead",
        (
            "trueppm_scheduler.models.*",
            "trueppm_scheduler.derive.*",
            "trueppm_scheduler.cli.*",
        ),
        # Two: one job took 87 min at 3,827 mutants, and the scope has since grown
        # to 4,278, which leaves too little of the 100 min budget.
        2,
    ),
    # Four: 722 mutants took 74-169 min of mutant phase unsharded (6 runs, 6
    # workers), so about 19-43 min per shard. The arithmetic is beside the job.
    # A new engine module lands here, so it is never silently unrun.
    Scope("engine", ("trueppm_scheduler.engine.*",), 4, excludes=_PASSES),
    # Six: 1,460 mutants (mutmut 3.8.0) at the engine's slowest observed pace is
    # about 57 min per shard. An estimate until the first weekly run.
    Scope("passes", _PASSES, 6, gated=False),
)

SHARD_JOB = "scheduler:mutation:shard"
MUTANTS_DIR = Path("mutants")
# `mutmut results` words that are a verdict. Anything else ("not checked",
# "check was interrupted by user") means the mutant was not measured.
CHECKED = frozenset(
    {
        "killed",
        "timeout",
        "survived",
        "suspicious",
        "segfault",
        "no tests",
        "skipped",
        "caught by type check",
    }
)


def total_shards() -> int:
    """Return the number of CI jobs the CI file must run."""
    return sum(s.shards for s in SCOPES)


def slot(index: int, total: int) -> tuple[Scope, int]:
    """Map a 1-based ``CI_NODE_INDEX`` of ``total`` to (scope, 0-based shard).

    Raises:
        ValueError: ``total`` is not the sum of the shard counts, or ``index``
            is out of range. Either means a scope would go unrun.
    """
    if total != total_shards():
        raise ValueError(f"CI_NODE_TOTAL is {total}, but SCOPES need {total_shards()} jobs")
    if not 1 <= index <= total:
        raise ValueError(f"CI_NODE_INDEX {index} is outside 1..{total}")
    offset = index - 1
    for scope in SCOPES:
        if offset < scope.shards:
            return scope, offset
        offset -= scope.shards
    raise AssertionError("unreachable")


def scope_names(scope: Scope, names: Sequence[str]) -> list[str]:
    """Return the sorted names that belong to ``scope``."""
    return sorted(
        n
        for n in names
        if any(fnmatch.fnmatchcase(n, p) for p in scope.patterns)
        and not any(fnmatch.fnmatchcase(n, p) for p in scope.excludes)
    )


def deal(names: Sequence[str], shard: int, shards: int) -> list[str]:
    """Round-robin: shard ``k`` takes the names whose ordinal is ``k`` modulo ``shards``."""
    return list(names[shard::shards])


def parse_results(text: str) -> dict[str, str]:
    """Parse ``mutmut results --all true`` into ``{mutant name: status}``."""
    found: dict[str, str] = {}
    for raw in text.splitlines():
        name, sep, status = raw.strip().rpartition(": ")
        if sep and "__mutmut_" in name:
            found[name] = status.strip()
    return found


def generate_names(workers: int) -> list[str]:
    """Generate the mutants and return every mutant name (cwd: packages/scheduler)."""
    from mutmut import __main__ as mm
    from mutmut.mutation.trampoline import set_mutant_under_test
    from mutmut.utils.file_utils import copy_also_copy_files, copy_src_dir, setup_source_paths

    set_mutant_under_test("mutant_generation")
    MUTANTS_DIR.mkdir(exist_ok=True)
    copy_src_dir()
    copy_also_copy_files()
    setup_source_paths()
    mm.create_mutants(workers)
    mutants, _ = mm.collect_source_file_mutation_data(mutant_names=())
    set_mutant_under_test("")
    return [name for _, name, _ in mutants]


def run_shard(index: int, total: int, workers: int, budget: int) -> int:
    """Run one shard and write its ``mutants/shard-<index>.json``."""
    try:
        scope, shard = slot(index, total)
    except ValueError as exc:
        print(f"NOT MEASURED: {exc}", file=sys.stderr)
        return 2
    universe = scope_names(scope, generate_names(workers))
    mine = deal(universe, shard, scope.shards)
    if not mine:
        print(f"NOT MEASURED: {scope.name} shard {shard} has no mutant", file=sys.stderr)
        return 2
    print(f"{scope.name} shard {shard + 1}/{scope.shards}: {len(mine)} of {len(universe)} mutants")
    sys.stdout.flush()
    # SIGINT is mutmut's graceful stop: it kills its children and saves results
    # (#5410). Exit 124 means the budget ran out.
    rc = subprocess.run(
        [
            "timeout",
            "-s",
            "INT",
            "-k",
            "120",
            str(budget),
            "mutmut",
            "run",
            "--max-children",
            str(workers),
            *mine,
        ],
        check=False,
    ).returncode
    if rc == 124:
        print(f"mutmut run hit its {budget}s budget; the report job will fail on what is unchecked")
    elif rc != 0:
        # Not fatal here: the verdicts below say what was measured (#3216).
        print(f"mutmut run exited {rc}")
    shown = subprocess.run(
        ["mutmut", "results", "--all", "true"], capture_output=True, text=True, check=False
    ).stdout
    verdicts = parse_results(shown)
    results = {name: verdicts.get(name, "not checked") for name in mine}
    (MUTANTS_DIR / f"shard-{index}.json").write_text(
        json.dumps(
            {
                "scope": scope.name,
                "shard": shard,
                "shards": scope.shards,
                "universe": universe,
                "results": results,
            }
        ),
        "utf-8",
    )
    checked = sum(status in CHECKED for status in results.values())
    print(f"checked {checked} of {len(mine)}")
    return 0 if checked else 2


def merge_shards(
    paths: Sequence[Path], notes: list[str] | None = None
) -> tuple[dict[str, dict[str, str]], list[str]]:
    """Merge shard files into ``{scope: {name: status}}``, plus every reason not to trust them.

    Args:
        paths: The shard files.
        notes: Receives the same kinds of reason for a scope that is not gated;
            they are dropped when it is None.

    Returns:
        The merged verdicts and a list of problems. A non-empty list means "not
        measured": a missing, duplicate or inconsistent shard, or an in-scope
        mutant with no verdict.
    """
    problems: list[str] = []
    notes = [] if notes is None else notes
    seen: dict[tuple[str, int], Path] = {}
    universes: dict[str, list[str]] = {}
    merged: dict[str, dict[str, str]] = {s.name: {} for s in SCOPES}
    by_name = {s.name: s for s in SCOPES}
    for path in paths:
        try:
            data = json.loads(path.read_text("utf-8"))
            scope = by_name[data["scope"]]
            shard, shards = int(data["shard"]), int(data["shards"])
            universe = list(data["universe"])
            results = dict(data["results"])
        except (OSError, ValueError, KeyError, TypeError) as exc:
            problems.append(f"{path.name}: unreadable shard file ({type(exc).__name__}: {exc})")
            continue
        label = f"{scope.name} shard {shard + 1}/{shards}"
        sink = problems if scope.gated else notes
        if shards != scope.shards or not 0 <= shard < scope.shards:
            sink.append(f"{path.name}: {label}, but SCOPES says {scope.shards} shards")
            continue
        if (scope.name, shard) in seen:
            sink.append(f"{path.name}: duplicate of {label} ({seen[(scope.name, shard)].name})")
            continue
        seen[(scope.name, shard)] = path
        if universes.setdefault(scope.name, universe) != universe:
            sink.append(f"{path.name}: {label} saw a different {scope.name} mutant set")
            continue
        if sorted(results) != deal(universe, shard, shards):
            sink.append(f"{path.name}: {label} did not run its own slice")
            continue
        merged[scope.name].update(results)
    for scope in SCOPES:
        sink = problems if scope.gated else notes
        for shard in range(scope.shards):
            if (scope.name, shard) not in seen:
                sink.append(f"missing {scope.name} shard {shard + 1}/{scope.shards}")
        unchecked = sorted(n for n, s in merged[scope.name].items() if s not in CHECKED)
        if unchecked:
            sink.append(
                f"{len(unchecked)} {scope.name} mutants have no verdict, "
                f"e.g. {', '.join(unchecked[:5])}"
            )
    return merged, problems


def _stats(verdicts: dict[str, str]) -> dict[str, int]:
    """Counts in the ``export-cicd-stats`` key spelling."""
    keys = ["killed", "survived", "timeout", "suspicious", "segfault", "no tests", "skipped"]
    counts = {k.replace(" ", "_"): sum(s == k for s in verdicts.values()) for k in keys}
    counts["total"] = len(verdicts)
    return counts


def _result_lines(verdicts: dict[str, str]) -> str:
    return "".join(f"    {n}: {s}\n" for n, s in sorted(verdicts.items()))


def _load_check() -> ModuleType:
    """Import check_mutation_score.py from beside this file."""
    spec = importlib.util.spec_from_file_location(
        "check_mutation_score", Path(__file__).with_name("check_mutation_score.py")
    )
    assert spec is not None and spec.loader is not None
    check = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(check)
    return check


def report_ungated(
    shard_dir: Path, scope: Scope, verdicts: dict[str, str], notes: Sequence[str]
) -> None:
    """Print a report-only scope's score and write its files.

    ``mutmut-<scope>-results.txt`` is written for whatever was reached, for triage.
    ``mutmut-<scope>-stats.json`` is written only for a complete run, so a partial
    score is never read as the measurement a floor is set from.
    """
    (shard_dir / f"mutmut-{scope.name}-results.txt").write_text(_result_lines(verdicts), "utf-8")
    mine = [n for n in notes if f"{scope.name} " in n]
    if mine:
        for note in mine:
            print(f"{scope.name} (report only) NOT MEASURED: {note}", file=sys.stderr)
        return
    stats = _stats(verdicts)
    (shard_dir / f"mutmut-{scope.name}-stats.json").write_text(json.dumps(stats), "utf-8")
    score = _load_check().compute_score(stats)
    shown = "n/a" if score is None else f"{score:.1%}"
    print(f"{scope.name} (report only, no floor): {shown} of {len(verdicts)} mutants")


def report(shard_dir: Path, score_args: Sequence[str]) -> int:
    """Merge the shards in ``shard_dir``, write the merged artifacts and gate them."""
    notes: list[str] = []
    merged, problems = merge_shards(sorted(shard_dir.glob("shard-*.json")), notes)
    for scope in SCOPES:
        if not scope.gated:
            report_ungated(shard_dir, scope, merged[scope.name], notes)
    if problems:
        for problem in problems:
            print(f"NOT MEASURED: {problem}", file=sys.stderr)
        # No merged stats file on purpose: the conformance report must not
        # publish a score from a partial run.
        return 2
    results = shard_dir / "mutmut-results.txt"
    # Gated scopes only: check_mutation_score.py counts every engine line here
    # against the engine floor.
    results.write_text("".join(_result_lines(merged[s.name]) for s in SCOPES if s.gated), "utf-8")
    # Beachhead counts only: what this artifact has always meant to its readers
    # (scripts/gen-scheduler-conformance-report.py).
    stats = shard_dir / "mutmut-cicd-stats.json"
    stats.write_text(json.dumps(_stats(merged["beachhead"])), "utf-8")
    # The engine counts, for the same report (#5114).
    (shard_dir / "mutmut-engine-stats.json").write_text(
        json.dumps(_stats(merged["engine"])), "utf-8"
    )
    check = _load_check()
    args = [str(stats), "--results", str(results), "--require-engine-measured", *score_args]
    return int(check.main(args))


def ci_parallel(ci_text: str) -> int | None:
    """Return the ``parallel:`` count of the shard job in ``.gitlab-ci.yml``, or None."""
    block = re.search(rf"^{re.escape(SHARD_JOB)}:\n(.*?)(?=^\S|\Z)", ci_text, re.S | re.M)
    count = re.search(r"^  parallel: (\d+)\s*$", block.group(1), re.M) if block else None
    return int(count.group(1)) if count else None


def check_ci_file(ci_text: str) -> list[str]:
    """Return the disagreements between the CI file and ``SCOPES``."""
    found = ci_parallel(ci_text)
    if found != total_shards():
        return [f"{SHARD_JOB} has parallel: {found}, SCOPES need {total_shards()}"]
    return []


def _self_test(ci_file: Path | None) -> int:
    """Prove the merge still rejects, and that the CI file agrees with SCOPES."""
    failures: list[str] = []

    def universe(scope: Scope) -> list[str]:
        return scope_names(
            scope, [f"{scope.patterns[0][:-1]}x_f__mutmut_{i}" for i in range(2 * scope.shards + 1)]
        )

    good: list[dict[str, object]] = []
    for index in range(1, total_shards() + 1):
        scope, shard = slot(index, total_shards())
        names = universe(scope)
        good.append(
            {
                "scope": scope.name,
                "shard": shard,
                "shards": scope.shards,
                "universe": names,
                "results": dict.fromkeys(deal(names, shard, scope.shards), "killed"),
            }
        )
    gated_names = {s.name for s in SCOPES if s.gated}
    ungated = [d for d in good if d["scope"] not in gated_names]
    good = [d for d in good if d["scope"] in gated_names]
    last = good[-1]
    assert isinstance(last["results"], dict)
    unchecked = {**last, "results": dict.fromkeys(last["results"], "not checked")}
    cases = {
        "a complete set": (good + ungated, False),
        "a missing report-only scope": (good, False),
        "a missing shard": (good[:-1], True),
        "a duplicate shard": ([*good, good[-1]], True),
        "an unchecked mutant": ([*good[:-1], unchecked], True),
        "a different mutant set": ([*good[:-1], {**last, "universe": []}], True),
    }
    with tempfile.TemporaryDirectory() as tmp:
        for name, (shards, want_problem) in cases.items():
            directory = Path(tmp) / name.replace(" ", "-")
            directory.mkdir()
            for i, data in enumerate(shards):
                (directory / f"shard-{i}.json").write_text(json.dumps(data), "utf-8")
            _, problems = merge_shards(sorted(directory.glob("shard-*.json")))
            if bool(problems) != want_problem:
                failures.append(f"{name}: problems={problems}")
    if ci_file is not None:
        failures += check_ci_file(ci_file.read_text("utf-8"))
    if not check_ci_file(f"{SHARD_JOB}:\n  parallel: {total_shards() + 1}\n"):
        failures.append("a wrong parallel: count was accepted")
    for failure in failures:
        print(f"SELF-TEST FAILED: {failure}", file=sys.stderr)
    if not failures:
        print(f"SELF-TEST OK: {len(cases)} merge cases, {total_shards()} shards")
    return 1 if failures else 0


def main(argv: list[str] | None = None) -> int:
    """CLI entry point. Returns the process exit code."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--ci-file", type=Path, help="with --self-test: check its parallel: count")
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("run")
    rep = sub.add_parser("report")
    rep.add_argument("--shard-dir", type=Path, default=MUTANTS_DIR)
    args, rest = parser.parse_known_args(argv)

    if args.self_test:
        return _self_test(args.ci_file)
    if args.command == "report":
        return report(args.shard_dir, rest)
    if args.command == "run" and not rest:
        return run_shard(
            int(os.environ["CI_NODE_INDEX"]),
            int(os.environ["CI_NODE_TOTAL"]),
            int(os.environ["MUTMUT_WORKERS"]),
            int(os.environ["MUTMUT_RUN_BUDGET"]),
        )
    parser.error("give a command (run, report) or --self-test")


if __name__ == "__main__":
    raise SystemExit(main())
