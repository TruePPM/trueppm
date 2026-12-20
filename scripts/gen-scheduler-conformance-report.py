#!/usr/bin/env python3
"""gen-scheduler-conformance-report.py -- the scheduler's verification story, as a page (#4685).

An external assessment of 0.4.0 rated "independent verification" 7.5/10 and asked for a
scheduler-only conformance and benchmark report. The oracles, fuzzers and parity suites it
asked for already exist under ``packages/scheduler/tests/``; nothing published them. This
generates the page from the repo and from CI artifacts rather than from prose. The refusal
list, budgets, corpora and mutation scope are read from the tree; the coverage matrix cells
are hand-declared (see below) and only checked for the existence of the tests they cite.

Two parts, with different lifetimes:

  STATIC   deterministic facts read from the tree: the oracle coverage matrix, the refusal
           list (verbatim from ``test_cpm_oracle.py``'s docstring), Hypothesis budgets, the
           committed corpora, and the mutation scope. Committed into
           ``architecture/scheduler-conformance.md`` between the ``generated:`` markers;
           ``--check`` fails when the committed block no longer matches the tree, so the page
           cannot rot, and ``--write`` regenerates it.
  RELEASE  numbers that exist only after a run: engine version / git sha / date, mutation
           score, benchmark timings, Python<->Rust parity result. ``--release OUT`` writes
           them (plus the static part) to a file from the artifact paths given; with
           ``--strict`` ANY missing input is an error and nothing is written, because a
           partial report is worse than none.

THE MATRIX IS DECLARED, NOT DERIVED. A cell's status is a human claim about what a generator
draws, and no static read of a Hypothesis strategy can recover that. What the script does
enforce is that every test a cell cites still exists (AST), so deleting an oracle property
turns the page's claim into a failure instead of a lie. A reviewer still has to check the
cell values against the generators when they change -- the cites bound the claim, they do
not prove it.

Usage:
  python3 scripts/gen-scheduler-conformance-report.py --check | --write | --self-test
  python3 scripts/gen-scheduler-conformance-report.py --release OUT --strict \\
      --benchmark packages/scheduler/benchmark.json --mutation mutants/mutmut-cicd-stats.json \\
      --numpy-version <x.y.z> --sha <git sha>
"""

from __future__ import annotations

import argparse
import ast
import datetime as dt
import fnmatch
import json
import re
import sys
import tempfile
import tomllib
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SCHED = "packages/scheduler"
TESTS = f"{SCHED}/tests"
ORACLE_FILE = f"{TESTS}/test_cpm_oracle.py"
PAGE = "packages/website/src/content/docs/architecture/scheduler-conformance.md"
CORPUS = "packages/wasm-scheduler/fixtures/oracle/corpus.json"
BEGIN, END = "<!-- generated:begin -->", "<!-- generated:end -->"

LINKS = ("FS", "SS", "SF", "FF")
STATES = ("live", "complete, no actuals", "complete, with actuals")
SCOPES = ("project calendar", "per-task calendars")

REF, PAR, NOT = "reference-checked", "parity-only", "not generated"

# (link, state, scope) -> (status, cited tests). Anything absent is NOT generated.
# Verified by hand against ``progress_projects(modeled=True)``: an FF/SF link is drawn and
# reference-checked in every state whether its two tasks share a calendar or not (ADR-1574,
# #4639 lifted the cross-calendar refusal). A completed milestone with recorded actuals is
# drawn with the API's hand-backs and reference-checked (#4684), except two refused corners.
_NET = ("test_python_engine_matches_reference_on_networks_of_work",)
_PROG = ("test_python_engine_matches_reference_with_progress",)
MATRIX: dict[tuple[str, str, str], tuple[str, tuple[str, ...]]] = {}
for _l in LINKS:
    MATRIX[(_l, STATES[0], SCOPES[0])] = (REF, _NET)
    MATRIX[(_l, STATES[1], SCOPES[0])] = (REF, _PROG)
    MATRIX[(_l, STATES[2], SCOPES[0])] = (REF, _PROG)
    for _s in STATES:
        MATRIX[(_l, _s, SCOPES[1])] = (REF, _PROG)

# The Monte Carlo row (#5267): ``monte_carlo()`` compared run for run with
# ``tests/oracle/reference_monte_carlo.py``. Verified by hand against ``mc_projects()``:
# tasks with work, FS/SS links at any lag, the project calendar, no progress.
MC_ORACLE_FILE = f"{TESTS}/test_monte_carlo_reference_oracle.py"
MC_REFERENCE = f"{TESTS}/oracle/reference_monte_carlo.py"
_MC = ("test_monte_carlo_matches_the_reference_run_for_run",)
MC_MATRIX: dict[str, tuple[str, tuple[str, ...]]] = dict.fromkeys(LINKS, (REF, _MC))
MC_CITED = sorted({t for _, ts in MC_MATRIX.values() for t in ts})

# Footnote markers appended to a cell's status.
_X_CAL, _X_MS = "\u2020", "\u2021"


def _marks(link: str, state: str, scope: str) -> str:
    out = ""
    if scope == SCOPES[1] and link in ("SF", "FF"):
        out += _X_CAL
    if state == STATES[2]:
        out += _X_MS
    return out


CITED = sorted({t for _, ts in MATRIX.values() for t in ts})


def read(rel: str) -> str:
    return (REPO / rel).read_text(encoding="utf-8")


def test_names(rel: str) -> set[str]:
    return {
        n.name for n in ast.walk(ast.parse(read(rel))) if isinstance(n, ast.FunctionDef)
    }


def given_counts() -> dict[str, int]:
    out: dict[str, int] = {}
    for p in sorted((REPO / TESTS).glob("test_*.py")):
        tree = ast.parse(p.read_text(encoding="utf-8"))
        n = sum(
            1
            for f in ast.walk(tree)
            if isinstance(f, ast.FunctionDef)
            and any(
                (isinstance(d, ast.Call) and getattr(d.func, "id", "") == "given")
                or (isinstance(d, ast.Name) and d.id == "given")
                for d in f.decorator_list
            )
        )
        if n:
            out[p.name] = n
    return out


def refusal_text() -> list[str]:
    """The oracle module's own bullets on what it does NOT generate, verbatim.

    Two bullets of the module docstring carry the list: what the reference comparison
    generates (and the shapes it refuses), and the summary-task limits. Markdown has no
    use for reST's double backticks, so those become single; the words are untouched.
    """
    doc = ast.get_docstring(ast.parse(read(ORACLE_FILE))) or ""
    bullets = re.split(r"\n(?=\* )", doc)
    keep = [
        b
        for b in bullets
        if b.startswith(("* Generated for the reference comparison", "* Summary tasks"))
    ]
    if len(keep) != 2:
        raise SystemExit(
            f"{ORACLE_FILE}: expected the 'Generated for the reference comparison' and "
            "'Summary tasks' bullets in the module docstring; the refusal list moved."
        )
    out = []
    for b in keep:
        text = " ".join(b.split())[2:]
        out.append(text.replace("``", "`").split(" The perturbation oracle")[0])
    return out


def budgets() -> dict[str, str]:
    conf = read(f"{TESTS}/conftest.py")
    gate = re.search(r'register_profile\("gate",\s*max_examples=(\d+)', conf)
    deep = re.search(r'FUZZ_MAX_EXAMPLES",\s*"(\d+)"', conf)
    ci = read(".gitlab-ci.yml")
    block = ci[ci.index("\nscheduler:fuzz-deep:") :]
    ci_deep = re.search(r'FUZZ_MAX_EXAMPLES:\s*"(\d+)"', block)
    if not (gate and deep and ci_deep):
        raise SystemExit(
            "cannot read the Hypothesis budgets (conftest.py / scheduler:fuzz-deep)"
        )
    return {
        "gate": gate.group(1),
        "deep-default": deep.group(1),
        "fuzz-deep": ci_deep.group(1),
    }


def corpora() -> dict[str, int]:
    c = json.loads(read(CORPUS))
    ms = REPO / TESTS / "fixtures" / "msproject"
    stab = REPO / TESTS / "fixtures" / "stability"
    rows = sum(
        len(json.loads(f.read_text(encoding="utf-8"))["expected"])
        for f in sorted(ms.glob("*.json"))
    )
    return {
        "msproject-saved-rows": rows,
        "rust-parity-cases": len(c["cases"]),
        "msproject-fixtures": len(list(ms.glob("*.json")))
        + len(list(ms.glob("*.mpp"))),
        "stability-corpora": len([d for d in stab.iterdir() if d.is_dir()]),
    }


def mutation_scope() -> list[str]:
    cfg = tomllib.loads(read(f"{SCHED}/pyproject.toml"))["tool"]["mutmut"]
    return [re.sub(r"^\*/", "", m) for m in cfg["only_mutate"]]


def _job_body(ci: str, job: str) -> str:
    m = re.search(rf"^{re.escape(job)}:\n(.*?)(?=^\S|\Z)", ci, re.S | re.M)
    return m.group(1) if m else ""


def mutation_floors(ci: str | None = None) -> dict[str, str]:
    """Read the mutation floors and the engine floor's measurement date.

    ``MUTATION_MIN`` comes from ``scheduler:mutation``. The engine floor is applied by
    ``scheduler:mutation:engine`` (the parent passes ``--engine-min 0``), so it is read
    from that job's block first and falls back to the value it inherits from the
    parent. Read from ``.gitlab-ci.yml`` rather than restated here, so the page cannot
    keep quoting a floor the job no longer enforces (#4687). A key neither job sets is
    reported as ``not set``, never guessed.
    """
    if ci is None:
        ci = read(".gitlab-ci.yml")
    parent = _job_body(ci, "scheduler:mutation")
    shard = _job_body(ci, "scheduler:mutation:engine")

    def find(body: str, key: str) -> str | None:
        v = re.search(rf'^\s+{key}:[ \t]*"?([^"\n#]*?)"?[ \t]*(?:#.*)?$', body, re.M)
        return v.group(1) if v else None

    out = {"MUTATION_MIN": find(parent, "MUTATION_MIN") or "not set"}
    for key in ("MUTATION_ENGINE_MIN", "MUTATION_ENGINE_MIN_MEASURED"):
        v = find(shard, key)
        out[key] = v if v is not None else (find(parent, key) or "not set")
    return out


def mutation_floor_line(ci: str | None = None) -> str:
    """The published floors sentence; a floor not yet measured says so, not a date."""
    f = mutation_floors(ci)
    when = f["MUTATION_ENGINE_MIN_MEASURED"]
    source = (
        f"set from a measurement on {when}"
        if re.fullmatch(r"\d{4}-\d{2}-\d{2}", when)
        else "not yet set from a measurement, so it reports and does not gate"
    )
    return (
        f"Score floors: `MUTATION_MIN` {f['MUTATION_MIN']} over the non-engine modules, "
        "enforced by `scheduler:mutation`; `MUTATION_ENGINE_MIN` "
        f"{f['MUTATION_ENGINE_MIN']} over the mutated `engine/` modules, enforced by "
        f"`scheduler:mutation:engine`, {source}."
    )


ENGINE_DIR = f"{SCHED}/src/trueppm_scheduler/engine"


def engine_scope(
    only_mutate: list[str] | None = None, engine_files: list[str] | None = None
) -> tuple[list[str], list[str]]:
    """Split the ``engine/`` tree into (mutated, not mutated) by ``only_mutate``.

    Derived from the globs matched against the files actually on disk, never from a
    filename substring: the engine is a package (#4550), so a per-module entry such as
    ``*/engine/cpm.py`` must flip exactly that module. Sub-packages (``montecarlo/``) are
    reported as one ``dir/*`` group when no file in them is mutated, otherwise per file.
    """
    if only_mutate is None:
        only_mutate = tomllib.loads(read(f"{SCHED}/pyproject.toml"))["tool"]["mutmut"][
            "only_mutate"
        ]
    if engine_files is None:
        root = REPO / ENGINE_DIR
        engine_files = sorted(
            p.relative_to(root).as_posix()
            for p in root.rglob("*.py")
            if p.name != "__init__.py"
        )
    mutated: list[str] = []
    groups: dict[str, list[bool]] = {}
    for rel in engine_files:
        hit = any(
            fnmatch.fnmatch(f"{ENGINE_DIR}/{rel}", g)
            or fnmatch.fnmatch(f"src/trueppm_scheduler/engine/{rel}", g)
            for g in only_mutate
        )
        head = rel.split("/")[0] if "/" in rel else ""
        groups.setdefault(head, []).append(hit)
        if hit:
            mutated.append(rel)
    unmutated: list[str] = []
    for rel in engine_files:
        head = rel.split("/")[0] if "/" in rel else ""
        if rel in mutated:
            continue
        if head:
            tag = f"{head}/*"
            if not any(groups[head]) and tag not in unmutated:
                unmutated.append(tag)
            elif any(groups[head]):
                unmutated.append(rel)
        else:
            unmutated.append(rel)
    return mutated, unmutated


def engine_scope_line(
    only_mutate: list[str] | None = None, engine_files: list[str] | None = None
) -> str:
    mutated, unmutated = engine_scope(only_mutate, engine_files)
    if not mutated:
        return "No `engine/` module is mutated: its mutants are not scored."
    line = "Engine modules mutated: " + ", ".join(f"`{m}`" for m in mutated)
    if unmutated:
        line += "; not mutated: " + ", ".join(f"`{m}`" for m in unmutated)
    return line + "."


def mc_refusal_text() -> list[str]:
    """The Monte Carlo reference's own 'Not modeled' bullets, verbatim (#5267)."""
    doc = ast.get_docstring(ast.parse(read(MC_REFERENCE))) or ""
    head = "Not modeled, and refused by"
    if head not in doc:
        raise SystemExit(f"{MC_REFERENCE}: the 'Not modeled' list moved.")
    section = doc.split(head, 1)[1].split("\n\n", 1)[1].split("\n\nThose are", 1)[0]
    return [
        " ".join(b.split())[2:].replace("``", "`")
        for b in re.split(r"\n(?=\* )", section)
    ]


def mc_block() -> list[str]:
    names = test_names(MC_ORACLE_FILE)
    missing = [t for t in MC_CITED if t not in names]
    if missing:
        raise SystemExit(
            f"Monte Carlo row cites tests that no longer exist in {MC_ORACLE_FILE}: "
            f"{missing}. Update MC_MATRIX in scripts/gen-scheduler-conformance-report.py."
        )
    lines = [
        "",
        "### Monte Carlo reference coverage",
        "",
        "| Pass | " + " | ".join(LINKS) + " |",
        "|" + "---|" * (len(LINKS) + 1),
        "| `monte_carlo()`, live / project calendar | "
        + " | ".join(MC_MATRIX.get(link, (NOT, ()))[0] for link in LINKS)
        + " |",
        "",
        f"*{REF}*: each seeded run's sampled durations, every task's finish day, the "
        "`distribution` and P50/P80/P95 are compared exactly with an independent reference "
        "(`tests/oracle/reference_monte_carlo.py`) that draws the same per-task streams one "
        "scalar at a time and schedules each run one task at a time. Every other state and "
        "scope is not generated for this comparison. Cited: "
        + ", ".join(f"`{t}`" for t in MC_CITED)
        + ".",
        "",
        "**What the Monte Carlo reference refuses, verbatim from its documentation:**",
        "",
    ]
    lines += [f"> * {p}\n>" for p in mc_refusal_text()]
    lines[-1] = lines[-1].rstrip(">").rstrip()
    return lines


def static_block() -> str:
    names = test_names(ORACLE_FILE)
    missing = [t for t in CITED if t not in names]
    if missing:
        raise SystemExit(
            f"matrix cites tests that no longer exist in {ORACLE_FILE}: {missing}. "
            "Update MATRIX in scripts/gen-scheduler-conformance-report.py."
        )
    lines = ["### Oracle coverage matrix", ""]
    head = ["Link"] + [f"{s} / {c}" for s in STATES for c in SCOPES]
    lines += ["| " + " | ".join(head) + " |", "|" + "---|" * len(head)]
    for link in LINKS:
        row = [link]
        for s in STATES:
            for c in SCOPES:
                row.append(MATRIX.get((link, s, c), (NOT, ()))[0] + _marks(link, s, c))
        lines.append("| " + " | ".join(row) + " |")
    lines += [
        "",
        f"*{REF}*: the Python engine is compared date-for-date with an independent "
        f"reference implementation (`tests/oracle/reference_cpm.py`). *{PAR}*: no reference "
        "comparison, but a property over the engine's own output (the slip oracle) or a "
        f"Python/Rust comparison covers it. *{NOT}*: no generator draws that shape. "
        "Cell values are declared by hand in the generator and reviewed against the "
        "oracle's strategies; the build checks only that each cited property still exists: "
        + ", ".join(f"`{t}`" for t in CITED)
        + ".",
        "",
        f"{_X_CAL} On per-task calendars an FF/SF link is drawn both between two tasks on the "
        "same calendar and across two different calendars, where the predecessor's calendar "
        "reads the anchor and the successor's places the finish (ADR-1574, #4639).",
        "",
        f"{_X_MS} A completed milestone with recorded actuals is drawn with the "
        "`live_day_end_on` and `live_link_on` hand-backs the API passes and compared against "
        "the sign-off pin (#4684). Two corners are not generated, because the reference "
        "refuses them: a start-of-day sign-off after non-working time with no "
        "`live_link_on` (#5052), and an end-of-day pin on a day the milestone's own "
        "calendar does not work.",
        "",
        "**What the reference refuses, verbatim from the oracle's own documentation:**",
        "",
    ]
    lines += [f"> {p}\n>" for p in refusal_text()]
    lines[-1] = lines[-1].rstrip(">").rstrip()
    lines += mc_block()
    b, cp = budgets(), corpora()
    given = given_counts()
    lines += [
        "",
        "### Hypothesis budgets",
        "",
        "| Profile | Examples per property |",
        "|---|---|",
        f"| `gate` (every pipeline, derandomized) | {b['gate']} |",
        f"| `scheduler:fuzz-deep` (nightly, randomized) | {int(b['fuzz-deep']):,} |",
        "",
        f"{sum(given.values())} Hypothesis properties across {len(given)} test files; "
        f"the {min(8, len(given))} with the most: "
        + ", ".join(
            f"`{f}` ({n})" for f, n in sorted(given.items(), key=lambda kv: -kv[1])[:8]
        )
        + ".",
        "",
        "### Committed corpora",
        "",
        f"- **Python/Rust parity corpus**: {cp['rust-parity-cases']} cases generated by the "
        "reference, asserted against the Rust engine under `wasm:test`.",
        f"- **MS Project known-answer fixtures**: {cp['msproject-fixtures']} files, "
        f"{cp['msproject-saved-rows']} saved task rows that `test_known_answer_parity` "
        "asserts at day level against `schedule()`.",
        f"- **Cross-version result-stability corpora**: {cp['stability-corpora']} frozen "
        "versions.",
        "",
        "### Mutation testing scope",
        "",
        "Mutated modules: "
        + ", ".join(f"`{m}`" for m in mutation_scope())
        + ". "
        + engine_scope_line(),
        "",
        mutation_floor_line(),
    ]
    return "\n".join(lines)


def splice(page: str, block: str) -> str:
    if BEGIN not in page or END not in page:
        raise SystemExit(f"{PAGE} lacks the {BEGIN} / {END} markers")
    head, rest = page.split(BEGIN, 1)
    _, tail = rest.split(END, 1)
    return f"{head}{BEGIN}\n\n{block}\n\n{END}{tail}"


NA = "not available in this release"


def release_report(
    benchmark: Path | None,
    mutation: Path | None,
    parity: Path | None,
    sha: str | None,
    strict: bool,
    numpy_version: str | None = None,
) -> str:
    """Render the per-release page; with ``strict`` any missing required input is fatal.

    Required: benchmark JSON, mutation stats, git sha, numpy version. The Rust parity
    result is optional because no CI job records one today; its section then says so
    instead of inventing a result.
    """
    missing = [
        n
        for n, v in (
            ("--benchmark", benchmark),
            ("--mutation", mutation),
            ("--sha", sha),
            ("--numpy-version", numpy_version),
        )
        if not v or (isinstance(v, Path) and not v.is_file())
    ]
    if missing and strict:
        raise SystemExit(
            f"missing input(s): {', '.join(missing)} -- refusing to publish a partial report"
        )
    version = tomllib.loads(read(f"{SCHED}/pyproject.toml"))["project"]["version"]
    beachhead = [m for m in mutation_scope() if not m.startswith("engine/")]
    out = [
        f"## trueppm-scheduler {version} conformance report",
        "",
        f"- Engine version: {version}",
        f"- Git sha: {sha or 'not recorded'}",
        f"- Generated: {dt.datetime.now(dt.UTC):%Y-%m-%d}",
        "",
        "### Mutation score",
        "",
    ]
    if mutation and mutation.is_file():
        s = json.loads(mutation.read_text())
        killed, survived = int(s.get("killed", 0)), int(s.get("survived", 0))
        total = killed + survived + int(s.get("timeout", 0))
        out.append(
            f"{killed} killed, {survived} survived ({killed / total:.1%} of scoreable mutants) "
            f"over {', '.join(beachhead)}. The `engine/` modules are scored by "
            "`scheduler:mutation:engine`; that score is not in this report."
            if total
            else "no scoreable mutants."
        )
    else:
        out.append(f"{NA}: no mutation stats artifact was supplied.")
    out.append("")
    out.append(engine_scope_line())
    out.append("")
    out.append(mutation_floor_line())
    out += ["", "### Benchmarks", ""]
    if benchmark and benchmark.is_file():
        data = json.loads(benchmark.read_text())
        mi = data.get("machine_info", {})
        out += [
            f"Host: {mi.get('cpu', {}).get('brand_raw', 'unknown')} "
            f"({mi.get('system', '?')} {mi.get('machine', '')}); Python "
            f"{mi.get('python_version', '?')}; numpy {numpy_version or '?'}.",
            "",
            "| Benchmark | Mean (ms) | Median (ms) | Rounds |",
            "|---|---|---|---|",
        ]
        for b in sorted(data["benchmarks"], key=lambda x: x["name"]):
            st = b["stats"]
            out.append(
                f"| `{b['name']}` | {st['mean'] * 1e3:.2f} | {st['median'] * 1e3:.2f} | {st['rounds']} |"
            )
    else:
        out.append(f"{NA}: no pytest-benchmark JSON was supplied.")
    out += [
        "",
        f"500-task regression guard value: {NA}: `scheduler:bench` asserts a 2 s "
        "ceiling and records no timing; the 500-task rows above are the measurement.",
        "",
        "### Python/Rust parity",
        "",
        f"{corpora()['rust-parity-cases']} reference-generated cases are committed.",
        "",
    ]
    out.append(
        parity.read_text().strip()
        if parity and parity.is_file()
        else f"Rust result: {NA}: `wasm:test` records no result artifact (it runs on "
        "wasm-scheduler path changes and the nightly)."
    )
    out += [
        "",
        "### Cross-version result stability",
        "",
        f"{NA}: `test_result_stability` asserts the frozen corpora under `scheduler:test` "
        "but no job records a diff count.",
    ]
    return "\n".join(out) + "\n\n" + static_block() + "\n"


def self_test() -> int:
    ok = True

    def check(cond: bool, msg: str) -> None:
        nonlocal ok
        if not cond:
            print(f"SELF-TEST FAIL: {msg}")
            ok = False

    block = static_block()
    check(
        "reference-checked" in block and "not generated" in block,
        "matrix lacks statuses",
    )
    check(
        block.count("\n| FS |") == 1 and block.count("\n| FF |") == 1,
        "matrix rows missing",
    )
    check("| `monte_carlo()`" in block and mc_refusal_text(), "Monte Carlo row missing")
    page = f"x\n{BEGIN}\nSTALE-CONTENT\n{END}\ny\n"
    new = splice(page, block)
    check(
        new.startswith("x\n") and new.endswith("\ny\n") and "STALE-CONTENT" not in new,
        "splice",
    )
    check(splice(new, block) == new, "splice is not idempotent")
    try:
        splice("no markers", block)
        check(False, "splice accepted a page without markers")
    except SystemExit:
        pass
    try:
        release_report(None, None, None, None, strict=True)
        check(False, "strict release accepted missing inputs")
    except SystemExit as e:
        check(
            "missing input" in str(e), "strict error does not name the missing inputs"
        )
    lenient = release_report(None, None, None, "abc", strict=False)
    check(NA + ": no mutation stats" in lenient, "lenient lacks explicit not-available")
    with tempfile.TemporaryDirectory() as td:
        sp = Path(td) / "stats.json"
        sp.write_text('{"killed": 9, "survived": 1}')
        rep = release_report(None, sp, None, "abc", strict=False)
        score = rep.split("### Mutation score", 1)[1].split("###", 1)[0]
        sentence = score.split(" The `engine/`", 1)[0]
        check("9 killed, 1 survived" in score, "mutation score sentence missing")
        check(
            "engine/" not in sentence,
            f"score sentence credits engine modules with the beachhead score: {sentence}",
        )
    ci2 = (
        'scheduler:mutation:\n  variables:\n    MUTATION_MIN: "0.95"\n'
        '    MUTATION_ENGINE_MIN: "0"\n    MUTATION_ENGINE_MIN_MEASURED: "not yet measured"\n'
        'scheduler:mutation:engine:\n  variables:\n    MUTATION_ENGINE_MIN: "0.8"\n'
        '    MUTATION_ENGINE_MIN_MEASURED: "2027-01-02"\n'
    )
    f2 = mutation_floors(ci2)
    check(
        f2["MUTATION_ENGINE_MIN"] == "0.8"
        and f2["MUTATION_ENGINE_MIN_MEASURED"] == "2027-01-02"
        and f2["MUTATION_MIN"] == "0.95",
        f"engine shard override must win over the inherited parent value: {f2}",
    )
    check(
        "scheduler:mutation:engine" in mutation_floor_line(ci2)
        and "2027-01-02" in mutation_floor_line(ci2),
        "floor line must name the engine shard and use its override",
    )
    ci3 = (
        'scheduler:mutation:\n  variables:\n    MUTATION_MIN: "0.95"\n'
        '    MUTATION_ENGINE_MIN: "0"\n'
        "scheduler:mutation:engine:\n  variables:\n    MUTATION_ENGINE_MIN: 0.8  # unquoted\n"
    )
    f3 = mutation_floors(ci3)
    check(
        f3["MUTATION_ENGINE_MIN"] == "0.8",
        f"an unquoted shard scalar must be read, not skipped for the parent's: {f3}",
    )
    check(engine_scope_line() in lenient, "mutation scope line missing")
    check(mutation_floor_line() in lenient, "mutation floor line missing")
    ci = (
        'a:\n  variables:\n    MUTATION_ENGINE_MIN: "0.5"\n'
        'scheduler:mutation:\n  variables:\n    MUTATION_MIN: "0.95"\n'
        '    MUTATION_ENGINE_MIN: "0.9"\n    MUTATION_ENGINE_MIN_MEASURED: "2026-12-16"\n'
        'api:mutation:\n  variables:\n    MUTATION_MIN: "0.1"\n'
    )
    check(
        mutation_floors(ci)
        == {
            "MUTATION_MIN": "0.95",
            "MUTATION_ENGINE_MIN": "0.9",
            "MUTATION_ENGINE_MIN_MEASURED": "2026-12-16",
        },
        f"floors must be read from the scheduler:mutation job only: {mutation_floors(ci)}",
    )
    check(
        mutation_floors("scheduler:mutation:\n  stage: test\n")["MUTATION_ENGINE_MIN"]
        == "not set",
        "an absent floor must read 'not set'",
    )
    live = mutation_floors()
    check(
        all(v != "not set" for v in live.values()),
        f"scheduler:mutation must set every floor key: {live}",
    )
    files = ["cpm.py", "forward.py", "montecarlo/sampling.py", "montecarlo/run.py"]
    none = engine_scope_line(["*/models.py"], files)
    check(
        none == "No `engine/` module is mutated: its mutants are not scored.",
        f"beachhead config must report no engine module mutated: {none}",
    )
    one = engine_scope_line(["*/models.py", "*/engine/cpm.py"], files)
    check(
        "mutated: `cpm.py`" in one
        and "`forward.py`" in one
        and "`montecarlo/*`" in one
        and "not mutated" in one
        and "out of scope" not in one
        and "No `engine/`" not in one,
        f"per-module glob must name cpm.py as mutated: {one}",
    )
    check(
        engine_scope(["*/engine/montecarlo/*.py"], files)[1]
        == ["cpm.py", "forward.py"],
        "a montecarlo glob must leave the top-level modules unmutated",
    )
    check("not available in this build" not in lenient, "stale wording")
    ghost = Path("/nonexistent/benchmark.json")
    try:
        release_report(ghost, ghost, None, "abc", strict=True, numpy_version="2.0")
        check(False, "strict accepted artifact paths that do not exist")
    except SystemExit as e:
        check(
            "--benchmark" in str(e) and "--mutation" in str(e),
            "strict error does not name the missing artifacts",
        )
    global CITED
    keep = CITED
    CITED = [*keep, "test_that_does_not_exist"]
    try:
        static_block()
        check(False, "a cited test that no longer exists was accepted")
    except SystemExit:
        pass
    CITED = keep
    print("self-test: OK" if ok else "self-test: FAILED")
    return 0 if ok else 1


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--write", action="store_true")
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("--release", type=Path)
    ap.add_argument("--strict", action="store_true")
    ap.add_argument("--benchmark", type=Path)
    ap.add_argument("--mutation", type=Path)
    ap.add_argument("--parity-result", type=Path)
    ap.add_argument("--sha")
    ap.add_argument("--numpy-version")
    a = ap.parse_args()
    if a.self_test:
        return self_test()
    if a.release:
        a.release.write_text(
            release_report(
                a.benchmark,
                a.mutation,
                a.parity_result,
                a.sha,
                a.strict,
                a.numpy_version,
            )
        )
        return 0
    page = read(PAGE)
    want = splice(page, static_block())
    if a.write:
        (REPO / PAGE).write_text(want, encoding="utf-8")
        return 0
    if want != page:
        print(
            f"{PAGE}: the generated block is stale against the tree. Run "
            "`python3 scripts/gen-scheduler-conformance-report.py --write`.",
            file=sys.stderr,
        )
        return 1
    print("scheduler-conformance page: up to date")
    return 0


if __name__ == "__main__":
    sys.exit(main())
