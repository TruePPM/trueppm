#!/usr/bin/env python3
"""An Accepted ADR must not name a repo Python module that does not exist (#2642).

ADR-0112 was Accepted and described ``apps/provenance/services.py`` in the present
tense while no such module existed, and it defined a review gate against it.

Rule: in every ``docs/adr/NNNN-*.md`` whose status starts with ``Accepted``, each
backticked path of the form ``packages/.../x.py`` or ``apps/<app>/.../x.py`` (an
optional ``:line`` or ``::name`` suffix is ignored) must be a file. ``apps/...`` is
looked up under ``packages/api/src/trueppm_api/``, ``packages/api/`` and
``packages/api/tests/``.

Opt-out, for a path that was deliberately removed or is explicitly future: put
``<!-- adr-path-ok: <path> <reason> -->`` anywhere in that ADR. The reason is
required, and a marker for a path that exists or is no longer named fails.

Existing violations live in ``scripts/adr-module-paths-baseline.txt``. It only
shrinks: a fixed entry left in it fails, and its size must equal ``BASELINE_SIZE``
below, so adding one means raising a number a reviewer sees in the diff.

What this cannot see: paths not in backticks (code fences, prose, links), paths
written with ``...``, ``*``, ``{}`` or ``<>``, bare filenames, dotted module names,
symbols inside a module that exists, non-Python files, and ADRs whose status is not
Accepted. It reads the tree only, never the tracker.

Usage:  scripts/check-adr-module-paths.py [ROOT] | --self-test
Exit:   0 clean, 1 violation.
"""

from __future__ import annotations

import re
import subprocess
import sys
import tempfile
from pathlib import Path

BASELINE_SIZE = 21
BASELINE = "scripts/adr-module-paths-baseline.txt"

_PATH = re.compile(
    r"`((?:packages|apps)/[A-Za-z0-9_./-]+\.py)(?:::[^`\n]*|:[0-9][0-9,:-]*)?`"
)
_OK = re.compile(r"<!--\s*adr-path-ok:\s*(\S+)[ \t]*(.*?)\s*-->")


def status(text: str) -> str:
    """The status line, in the four header shapes check-adr-status.sh reads."""
    for pattern in (
        r"^## Status:[ \t]*(.+)$",
        r"^(?:\s*[-*]\s*)?\*\*Status:\*\*[ \t]*(.+)$",
    ):
        match = re.search(pattern, text, re.M)
        if match:
            return match.group(1)
    block = re.search(r"^## Status[ \t]*\n(.*)", text, re.M | re.S)
    if block:
        for line in block.group(1).splitlines():
            if line.strip() and not line.lstrip().startswith(">"):
                return line.strip()
    return ""


def exists(root: Path, path: str) -> bool:
    if path.startswith("packages/"):
        return (root / path).is_file()
    bases = ("packages/api/src/trueppm_api", "packages/api", "packages/api/tests")
    return any((root / base / path).is_file() for base in bases)


def scan(root: Path) -> tuple[set[tuple[str, str]], list[str]]:
    """``(missing (adr, path) pairs, bad opt-out messages)``."""
    missing: set[tuple[str, str]] = set()
    bad: list[str] = []
    for adr in sorted((root / "docs/adr").glob("[0-9]*.md")):
        text = adr.read_text(encoding="utf-8")
        if not status(text).lstrip("* ").startswith("Accepted"):
            continue
        named = {m for m in _PATH.findall(text) if "..." not in m}
        allowed: set[str] = set()
        for path, reason in _OK.findall(text):
            if not reason:
                bad.append(f"{adr.name}: adr-path-ok for {path} has no reason")
            elif path not in named or exists(root, path):
                bad.append(f"{adr.name}: stale adr-path-ok for {path}")
            else:
                allowed.add(path)
        missing |= {(adr.name, p) for p in named - allowed if not exists(root, p)}
    return missing, bad


def check(root: Path, size: int) -> list[str]:
    missing, errors = scan(root)
    baseline_file = root / BASELINE
    lines = (
        baseline_file.read_text(encoding="utf-8").splitlines()
        if baseline_file.is_file()
        else []
    )
    baseline = {
        tuple(ln.split()) for ln in lines if ln.strip() and not ln.startswith("#")
    }
    for adr, path in sorted(missing - baseline):
        errors.append(f"{adr}: names `{path}`, which does not exist")
    for entry in sorted(baseline - missing):
        errors.append(f"{BASELINE}: remove the fixed entry {' '.join(entry)}")
    if len(baseline) != size:
        errors.append(
            f"{BASELINE} holds {len(baseline)} entries and BASELINE_SIZE is {size}. "
            "Lower the number after a fix; do not raise it to admit a new violation."
        )
    return errors


def self_test() -> int:
    failures = 0
    with tempfile.TemporaryDirectory() as tmp:

        def case(
            name: str,
            body: str,
            expect: str | None,
            header: str = "## Status\nAccepted",
            baseline: str = "",
            size: int = 0,
        ) -> None:
            nonlocal failures
            root = Path(tmp) / name
            (root / "docs/adr").mkdir(parents=True)
            (root / "scripts").mkdir()
            (root / "packages/api/src/trueppm_api/apps/real").mkdir(parents=True)
            (root / "packages/api/src/trueppm_api/apps/real/services.py").write_text("")
            (root / "docs/adr/0001-x.md").write_text(f"# ADR\n\n{header}\n\n{body}\n")
            (root / BASELINE).write_text(baseline)
            errors = check(root, size)
            ok = not errors if expect is None else any(expect in e for e in errors)
            print(f"SELF-TEST {'OK' if ok else 'FAILED'}: {name}")
            failures += not ok

        gone = "`apps/gone/services.py`"
        missing = "does not exist"
        case("existing-app-path", "`apps/real/services.py:12`", None)
        case("missing-app-path", gone, missing)
        case("missing-package-path", "`packages/api/nope.py::f`", missing)
        for name, header in (
            ("inline-heading", "## Status: Accepted (2026-01-01)"),
            ("bullet", "- **Status:** Accepted"),
            ("bold", "**Status:** Accepted"),
            ("blockquote-first", "## Status\n\n> note\n\nAccepted"),
        ):
            case(name, gone, missing, header=header)
        case("proposed-is-ignored", gone, None, header="## Status\nProposed")
        case("elided-is-ignored", "`packages/api/.../x.py`", None)
        ok_marker = "<!-- adr-path-ok: apps/gone/services.py removed on purpose -->"
        case("opt-out", f"{gone} {ok_marker}", None)
        case(
            "opt-out-no-reason",
            f"{gone} <!-- adr-path-ok: apps/gone/services.py -->",
            "no reason",
        )
        case("opt-out-stale", "<!-- adr-path-ok: apps/real/services.py x -->", "stale")
        entry = "0001-x.md apps/gone/services.py\n"
        case("baselined", gone, None, baseline=entry, size=1)
        case("baseline-grown", gone, "BASELINE_SIZE", baseline=entry, size=0)
        case(
            "baseline-fixed-entry", "", "remove the fixed entry", baseline=entry, size=1
        )
        # The command line itself must exit non-zero, not only check().
        root = Path(tmp) / "missing-app-path"
        rc = subprocess.run(
            [sys.executable, __file__, str(root)], capture_output=True
        ).returncode
        print(f"SELF-TEST {'OK' if rc == 1 else 'FAILED'}: exit status")
        failures += rc != 1
    return 1 if failures else 0


def main(argv: list[str]) -> int:
    if argv == ["--self-test"]:
        return self_test()
    root = Path(argv[0]) if argv else Path(__file__).resolve().parent.parent
    errors = check(root, BASELINE_SIZE)
    for error in errors:
        print(f"check-adr-module-paths: FAIL  {error}")
    if not errors:
        print("check-adr-module-paths: OK")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
