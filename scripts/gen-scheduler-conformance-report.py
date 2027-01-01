#!/usr/bin/env python3
"""gen-scheduler-conformance-report.py -- the scheduler's verification story, as a page (#4685).

An external assessment of 0.4.0 rated "independent verification" 7.5/10 and asked for a
scheduler-only conformance and benchmark report. The oracles, fuzzers and parity suites it
asked for already exist under ``packages/scheduler/tests/``; nothing published them. This
generates the page from the repo and from CI artifacts rather than from prose. The refusal
list, budgets, corpora and mutation scope are read from the tree; the coverage matrix cells
are derived from the strategies (see below).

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

THE MATRIX IS DERIVED (#5114). ``tests/test_oracle_coverage_matrix.py`` draws from the
oracle strategies, records each link type x task state x calendar scope it sees, and
holds ``tests/oracle/coverage_matrix.json`` to that. This script stays stdlib-only and
reads the file; it also checks that the properties it names still exist.

Usage:
  python3 scripts/gen-scheduler-conformance-report.py --check | --write | --self-test
  python3 scripts/gen-scheduler-conformance-report.py --release OUT --strict \\
      --benchmark packages/scheduler/benchmark.json --mutation mutants/mutmut-cicd-stats.json \\
      --mutation-engine mutants/mutmut-engine-stats.json --parity-result parity.md \\
      --measurements measurements.json --provenance provenance.json \\
      --numpy-version <x.y.z> --sha <git sha>

``measurements.json`` comes from ``packages/scheduler/scripts/measure_conformance.py`` and
``provenance.json`` from ``scripts/ci/fetch-conformance-inputs.py``.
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

REF, NOT = "reference-checked", "not generated"

# Which cells are drawn is DERIVED: tests/test_oracle_coverage_matrix.py draws from the
# oracle strategies and holds this file to what it sees (#5114). A drawn shape is
# reference-checked, because the reference strategies only keep shapes it models.
MATRIX_FILE = f"{TESTS}/oracle/coverage_matrix.json"
# The properties that run the reference comparison over those strategies.
_NET = ("test_python_engine_matches_reference_on_networks_of_work",)
_PROG = ("test_python_engine_matches_reference_with_progress",)

# The Monte Carlo row (#5267): ``monte_carlo()`` compared run for run with
# ``tests/oracle/reference_monte_carlo.py``.
MC_ORACLE_FILE = f"{TESTS}/test_monte_carlo_reference_oracle.py"
MC_REFERENCE = f"{TESTS}/oracle/reference_monte_carlo.py"
MC_CITED = ["test_monte_carlo_matches_the_reference_run_for_run"]

# Footnote markers appended to a cell's status.
_X_CAL, _X_MS = "\u2020", "\u2021"


def _marks(link: str, state: str, scope: str) -> str:
    out = ""
    if scope == SCOPES[1] and link in ("SF", "FF"):
        out += _X_CAL
    if state == STATES[2]:
        out += _X_MS
    return out


CITED = sorted({*_NET, *_PROG})


def drawn_cells(kind: str) -> set[str]:
    """The ``"LINK | state | scope"`` cells the strategies were observed to draw."""
    return set(json.loads(read(MATRIX_FILE))[kind])


def cell(cells: set[str], link: str, state: str, scope: str) -> str:
    return REF if f"{link} | {state} | {scope}" in cells else NOT


def read(rel: str) -> str:
    return (REPO / rel).read_text(encoding="utf-8")


def test_names(rel: str) -> set[str]:
    return {
        n.name for n in ast.walk(ast.parse(read(rel))) if isinstance(n, ast.FunctionDef)
    }


def given_counts() -> dict[str, int]:
    out: dict[str, int] = {}
    for p in sorted((REPO / TESTS).glob("test_*.py")):
        # Its ``@given`` samples the other strategies; it is not a property of its own.
        if p.name == "test_oracle_coverage_matrix.py":
            continue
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
        "hand-cases": len(
            [d for d in (REPO / TESTS / "fixtures" / "cpm").iterdir() if d.is_dir()]
        ),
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

    All three keys are set on ``scheduler:mutation``, the job that applies them
    (#5447). Read from ``.gitlab-ci.yml`` rather than restated here, so the page cannot
    keep quoting a floor the job no longer enforces (#4687). A key the job does not set
    is reported as ``not set``, never guessed.
    """
    if ci is None:
        ci = read(".gitlab-ci.yml")
    body = _job_body(ci, "scheduler:mutation")

    def find(key: str) -> str:
        v = re.search(rf'^\s+{key}:[ \t]*"?([^"\n#]*?)"?[ \t]*(?:#.*)?$', body, re.M)
        return v.group(1) if v else "not set"

    keys = ("MUTATION_MIN", "MUTATION_ENGINE_MIN", "MUTATION_ENGINE_MIN_MEASURED")
    return {key: find(key) for key in keys}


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
        f"{f['MUTATION_ENGINE_MIN']} over the mutated `engine/` modules, {source}."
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


def report_only_engine_files() -> set[str]:
    """``engine/`` files whose mutants run with no floor (#5377).

    Read from ``mutation_shards.py`` SCOPES, so the page cannot claim a score floor
    for a module whose survivors never reach the gate.
    """
    text = read(f"{SCHED}/scripts/mutation_shards.py")
    found = re.search(r"^_PASSES = \((.*?)^\)", text, re.S | re.M)
    if found is None:
        return set()
    modules = re.findall(r'"trueppm_scheduler\.engine\.(\w+)\.\*"', found.group(1))
    return {f"{module}.py" for module in modules}


def gated_engine_files() -> list[str]:
    return [m for m in engine_scope()[0] if m not in report_only_engine_files()]


def engine_scope_line(
    only_mutate: list[str] | None = None,
    engine_files: list[str] | None = None,
    report_only: set[str] | None = None,
) -> str:
    mutated, unmutated = engine_scope(only_mutate, engine_files)
    if report_only is None:
        report_only = report_only_engine_files()
    unscored = [m for m in mutated if m in report_only]
    mutated = [m for m in mutated if m not in report_only]
    if not mutated:
        return "No `engine/` module is mutated: its mutants are not scored."
    line = "Engine modules mutated: " + ", ".join(f"`{m}`" for m in mutated)
    if unscored:
        line += "; mutated but report-only, with no score floor yet: " + ", ".join(
            f"`{m}`" for m in unscored
        )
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
            f"{missing}. Update MC_CITED in scripts/gen-scheduler-conformance-report.py."
        )
    lines = [
        "",
        "### Monte Carlo reference coverage",
        "",
        "| Pass | " + " | ".join(LINKS) + " |",
        "|" + "---|" * (len(LINKS) + 1),
        "| `monte_carlo()`, live / project calendar | "
        + " | ".join(
            cell(drawn_cells("monte_carlo"), link, STATES[0], SCOPES[0])
            for link in LINKS
        )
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
            "Update _NET/_PROG in scripts/gen-scheduler-conformance-report.py."
        )
    lines = ["### Oracle coverage matrix", ""]
    head = ["Link"] + [f"{s} / {c}" for s in STATES for c in SCOPES]
    lines += ["| " + " | ".join(head) + " |", "|" + "---|" * len(head)]
    cells = drawn_cells("cpm")
    for link in LINKS:
        row = [link]
        for s in STATES:
            for c in SCOPES:
                status = cell(cells, link, s, c)
                row.append(status + (_marks(link, s, c) if status == REF else ""))
        lines.append("| " + " | ".join(row) + " |")
    lines += [
        "",
        f"*{REF}*: the Python engine is compared date-for-date with an independent "
        f"reference implementation (`tests/oracle/reference_cpm.py`). *{NOT}*: no strategy "
        "draws that shape. A link counts for a state or for per-task calendars when either "
        "of its two tasks has it. The cells are derived from what the oracle strategies "
        "actually draw (`tests/test_oracle_coverage_matrix.py` fails when they stop drawing "
        "one). Compared by: " + ", ".join(f"`{t}`" for t in CITED) + ".",
        "",
        f"{_X_CAL} On per-task calendars an FF/SF link is drawn both between two tasks on the "
        "same calendar and across two different calendars, where the predecessor's calendar "
        "reads the anchor and the successor's places the finish (ADR-1574, #4639).",
        "",
        f"{_X_MS} A completed milestone with recorded actuals is drawn with the "
        "`live_day_end_on`, `live_link_on` and `live_link_at_day_end` hand-backs the API "
        "passes and compared against "
        "the sign-off pin (#4684). Two corners are not generated, because the reference "
        "refuses them: a start-of-day sign-off after non-working time with no "
        "`live_link_on` (#5052), and an end-of-day pin on a day the milestone's own "
        "calendar does not work (#5406).",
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
        f"- **Hand-calculated corpus**: {cp['hand-cases']} cases whose expected CPM and "
        "Monte Carlo answers were worked out by hand, not produced by TruePPM code "
        "(`tests/test_external_oracle.py`).",
        f"- **Cross-version result-stability corpora**: {cp['stability-corpora']} frozen versions.",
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


def _score_line(label: str, path: Path | None, modules: list[str], strict: bool) -> str:
    """One scope's mutation score. A timeout counts as a kill, as the CI gate counts it."""
    if not (path and path.is_file()):
        return f"{label}: {NA}: no mutation stats artifact was supplied."
    s = json.loads(path.read_text(encoding="utf-8"))
    killed, survived = int(s.get("killed", 0)), int(s.get("survived", 0))
    timeout = int(s.get("timeout", 0))
    total = killed + survived + timeout
    if not total:
        if strict:
            raise SystemExit(f"{label}: the mutation stats measured nothing")
        return f"{label}: no scoreable mutants."
    return (
        f"{label} ({', '.join(modules)}): {killed} killed, {timeout} timed out, "
        f"{survived} survived ({(killed + timeout) / total:.1%} of scoreable mutants)."
    )


def bench_guard() -> str:
    """The 500-task ceiling ``scheduler:bench`` enforces, read from the test."""
    m = re.search(r"^\s+\(500, ([\d.]+), ", read(f"{TESTS}/test_bench.py"), re.M)
    if not m:
        raise SystemExit(f"{TESTS}/test_bench.py: the 500-task ceiling moved")
    return m.group(1)


def provenance_block(path: Path | None) -> list[str]:
    """Which pipeline, job and commit each downloaded artifact came from."""
    lines = ["### Input artifacts", ""]
    if not (path and path.is_file()):
        return [*lines, f"{NA}: no provenance file was supplied.", ""]
    lines += ["| File | Job | Job id | Pipeline id | Commit |", "|---|---|---|---|---|"]
    for r in json.loads(path.read_text(encoding="utf-8")):
        lines.append(
            f"| `{r['file']}` | `{r['job']}` | {r['job_id']} | {r['pipeline_id']} "
            f"| {r['sha']} |"
        )
    return [*lines, ""]


def measured_block(measured: dict | None) -> list[str]:
    """MS Project day-level match count and cross-version stability diff count."""
    out = ["", "### MS Project known-answer parity", ""]
    if measured is None:
        out.append(f"{NA}: no measurements file was supplied.")
    else:
        ms = measured["msproject"]
        out.append(
            f"{ms['matched']} of {ms['compared']} saved task dates matched at day level, "
            f"across {ms['fixtures']} fixture files (early start and early finish)."
        )
    out += ["", "### Cross-version result stability", ""]
    if measured is None:
        out.append(f"{NA}: no measurements file was supplied.")
    else:
        for s in measured["stability"]:
            out.append(
                f"- Against the `{s['stamp']}` stamp: {s['changed']} of {s['cases']} cases "
                f"have a changed value ({s['schedule_changed']} in the CPM schedule, "
                f"{s['monte_carlo_changed']} in Monte Carlo); {s['fields_only']} more "
                "differ only by fields added or removed."
            )
    return out


def release_report(
    benchmark: Path | None,
    mutation: Path | None,
    parity: Path | None,
    sha: str | None,
    strict: bool,
    numpy_version: str | None = None,
    measurements: Path | None = None,
    provenance: Path | None = None,
    mutation_engine: Path | None = None,
) -> str:
    """Render the per-release page; with ``strict`` any missing required input is fatal.

    Required: benchmark JSON, both mutation stats files, the Rust parity result, git
    sha, numpy version, the measurements from
    ``packages/scheduler/scripts/measure_conformance.py`` and the artifact provenance
    from ``scripts/ci/fetch-conformance-inputs.py``. Without ``strict`` an absent
    input is printed as not available, never invented.
    """
    missing = [
        n
        for n, v in (
            ("--benchmark", benchmark),
            ("--mutation", mutation),
            ("--mutation-engine", mutation_engine),
            ("--parity-result", parity),
            ("--sha", sha),
            ("--numpy-version", numpy_version),
            ("--measurements", measurements),
            ("--provenance", provenance),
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
        *provenance_block(provenance),
        "### Mutation score",
        "",
    ]
    for label, stats, modules in (
        ("Non-engine modules", mutation, beachhead),
        ("`engine/` modules", mutation_engine, gated_engine_files()),
    ):
        out += [_score_line(label, stats, modules, strict), ""]
    out.append(engine_scope_line())
    out.append("")
    out.append(mutation_floor_line())
    out += ["", "### Benchmarks", ""]
    if benchmark and benchmark.is_file():
        data = json.loads(benchmark.read_text())
        if strict and not data.get("benchmarks"):
            raise SystemExit("--benchmark: the file holds no benchmark timings")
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
        f"500-task regression guard: `scheduler:bench` fails a 500-task `schedule()` "
        f"over {bench_guard()} s. It records no timing; the 500-task rows above are "
        "the measurement.",
        "",
        "### Python/Rust parity",
        "",
        f"{corpora()['rust-parity-cases']} reference-generated cases are committed.",
        "",
    ]
    out.append(
        parity.read_text().strip()
        if parity and parity.is_file()
        else f"Rust result: {NA}: no `wasm:check` parity artifact was supplied."
    )
    measured = (
        json.loads(measurements.read_text(encoding="utf-8"))
        if measurements and measurements.is_file()
        else None
    )
    out += measured_block(measured)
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
        sentence = next(x for x in score.splitlines() if x.startswith("Non-engine"))
        check("9 killed, 0 timed out, 1 survived" in sentence, "mutation score missing")
        check(
            "engine/" not in sentence,
            f"score sentence credits engine modules with the beachhead score: {sentence}",
        )
    ci2 = (
        'scheduler:mutation:\n  variables:\n    MUTATION_MIN: "0.95"\n'
        "    MUTATION_ENGINE_MIN: 0.8  # unquoted\n"
        '    MUTATION_ENGINE_MIN_MEASURED: "2027-01-02"\n'
    )
    check(
        mutation_floors(ci2)["MUTATION_ENGINE_MIN"] == "0.8"
        and "2027-01-02" in mutation_floor_line(ci2),
        f"an unquoted scalar and its date must be read: {mutation_floors(ci2)}",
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
    ro = engine_scope_line(
        ["*/engine/cpm.py", "*/engine/forward.py"], files, {"forward.py"}
    )
    check(
        "mutated: `cpm.py`; mutated but report-only" in ro
        and "no score floor yet: `forward.py`; not mutated" in ro,
        f"a report-only module must not read as gated: {ro}",
    )
    check(
        report_only_engine_files() == {"forward.py", "backward.py"},
        f"report-only scope not read from SCOPES: {report_only_engine_files()}",
    )
    check("not available in this build" not in lenient, "stale wording")
    check(
        cell({"FS | live | project calendar"}, "SF", STATES[0], SCOPES[0]) == NOT,
        "a shape no strategy draws must read 'not generated'",
    )
    with tempfile.TemporaryDirectory() as td:
        m = Path(td) / "m.json"
        m.write_text(
            '{"msproject": {"matched": 7, "compared": 8, "fixtures": 1}, "stability": '
            '[{"stamp": "0.0.1", "cases": 5, "changed": 2, "fields_only": 1, '
            '"schedule_changed": 1, "monte_carlo_changed": 2}]}'
        )
        pv = Path(td) / "p.json"
        pv.write_text(
            '[{"file": "b.json", "job": "j", "job_id": 3, "pipeline_id": 4, "sha": "cafe"}]'
        )
        rep = release_report(
            None, None, None, "abc", strict=False, measurements=m, provenance=pv
        )
        check("7 of 8 saved task dates matched" in rep, "match count missing")
        check("2 of 5 cases" in rep, "stability diff count missing")
        check("| `b.json` | `j` | 3 | 4 | cafe |" in rep, "provenance row missing")
    ghost = Path("/nonexistent/benchmark.json")
    try:
        release_report(ghost, ghost, None, "abc", strict=True, numpy_version="2.0")
        check(False, "strict accepted artifact paths that do not exist")
    except SystemExit as e:
        check(
            "--benchmark" in str(e) and "--mutation" in str(e),
            "strict error does not name the missing artifacts",
        )
    # Strict: every input supplied builds; any one dropped or empty fails (#5114).
    with tempfile.TemporaryDirectory() as td:
        d = Path(td)
        stats = '{"killed": 8, "survived": 1, "timeout": 1}'
        files = {
            "benchmark": '{"benchmarks": [{"name": "b", "stats": '
            '{"mean": 1, "median": 1, "rounds": 1}}], "machine_info": {}}',
            "mutation": stats,
            "mutation_engine": stats,
            "parity": "Rust result: passed.",
            "measurements": '{"msproject": {"matched": 1, "compared": 1, "fixtures": 1},'
            ' "stability": []}',
            "provenance": "[]",
        }
        for key, body in files.items():
            (d / key).write_text(body)
        full: dict = {k: d / k for k in files}
        full.update(sha="abc", numpy_version="2.0", strict=True)
        rep = release_report(**full)
        check(
            "`engine/` modules (" in rep and "(90.0% of scoreable" in rep,
            "engine mutation score missing from a complete report",
        )
        check(
            "Rust result: passed." in rep and NA not in rep, "complete report has gaps"
        )
        for key in [*files, "sha", "numpy_version"]:
            try:
                release_report(**{**full, key: None})
                check(False, f"strict release built without {key}")
            except SystemExit as e:
                check("missing input" in str(e), f"{key}: wrong error {e}")
        (d / "benchmark").write_text('{"benchmarks": []}')
        try:
            release_report(**full)
            check(False, "strict release published an empty benchmark table")
        except SystemExit as e:
            check("no benchmark timings" in str(e), f"wrong error: {e}")
        (d / "benchmark").write_text(files["benchmark"])
        (d / "mutation_engine").write_text("{}")
        try:
            release_report(**full)
            check(False, "strict release published an unmeasured engine score")
        except SystemExit as e:
            check("measured nothing" in str(e), f"wrong error: {e}")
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
    ap.add_argument("--mutation-engine", type=Path)
    ap.add_argument("--sha")
    ap.add_argument("--numpy-version")
    ap.add_argument("--measurements", type=Path)
    ap.add_argument("--provenance", type=Path)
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
                a.measurements,
                a.provenance,
                a.mutation_engine,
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
