#!/usr/bin/env python3
"""The published correctness ledger cites only evidence that exists (#5268).

A ledger that drifts from the tree is the problem it was written to solve, so
every row must carry a test, issue or ADR link and every cited path must exist.
Issue *state* cannot be read offline; the release checklist covers that.

Runs in ``docs:static`` rather than the scheduler test suite, so a docs-only edit
to the page, or a moved ADR, is checked too. Standard library only.
"""

from __future__ import annotations

import re
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAGE = "packages/website/src/content/docs/architecture/scheduler-correctness-ledger.md"
STATUSES = {
    "Verified",
    "Known defect",
    "Not independently verified",
    "Deliberate limitation",
}
REPO_PATH = re.compile(r"/-/blob/main/((?:packages|docs)/[^)\s]+)")


def check(root: Path) -> list[str]:
    """Return one message per problem in the ledger under ``root``."""
    rows = [
        [cell.strip() for cell in line.strip("|").split("|")]
        for line in (root / PAGE).read_text(encoding="utf-8").splitlines()
        if line.startswith("| ") and not line.startswith("| Behavior ")
    ]
    if not rows:
        return ["no ledger rows parsed"]
    problems: list[str] = []
    cited: set[str] = set()
    for row in rows:
        if len(row) != 4:
            problems.append(f"row does not have four columns: {row[0]}")
            continue
        behavior, status, evidence, applies = row
        cited.update(REPO_PATH.findall(evidence))
        if status not in STATUSES:
            problems.append(f"unknown status {status!r}: {behavior}")
        if "](https://gitlab.com/trueppm/trueppm/-/" not in evidence:
            problems.append(f"no evidence link: {behavior}")
        if not applies:
            problems.append(f"empty 'Applies to': {behavior}")
        if status == "Verified" and "/tests/test_" not in evidence:
            problems.append(f"verified without a test: {behavior}")
        if status == "Known defect" and "/-/issues/" not in evidence:
            problems.append(f"defect without an issue: {behavior}")
    if not cited:
        problems.append("no repository paths parsed")
    problems += [
        f"cited path does not exist: {path}"
        for path in sorted(cited)
        if not (root / path).is_file()
    ]
    return problems


def self_test() -> int:
    """Plant each violation in a fixture tree and require it to be reported."""
    link = (
        "[t](https://gitlab.com/trueppm/trueppm/-/blob/main/packages/x/tests/test_a.py)"
    )
    issue = "[#1](https://gitlab.com/trueppm/trueppm/-/issues/1)"
    cases = {
        "": f"| ok | Verified | {link} | 0.5 |",
        "unknown status": f"| b | Fine | {link} | 0.5 |",
        "no evidence link": "| b | Deliberate limitation | none | 0.5 |",
        "empty 'Applies to'": f"| b | Verified | {link} |  |",
        "verified without a test": f"| b | Verified | {issue}, {link.replace('test_a', 'a')} | 0.5 |",
        "defect without an issue": f"| b | Known defect | {link} | 0.5 |",
        "cited path does not exist": f"| b | Verified | {link.replace('test_a', 'test_gone')} | 0.5 |",
        "four columns": f"| b | Verified | {link} |",
        "no ledger rows parsed": "prose only",
    }
    failed = 0
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        for name in ("test_a.py", "a.py"):
            target = root / "packages/x/tests" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.touch()
        page = root / PAGE
        page.parent.mkdir(parents=True)
        for expected, row in cases.items():
            page.write_text(row + "\n", encoding="utf-8")
            found = check(root)
            ok = any(expected in p for p in found) if expected else not found
            if not ok:
                failed += 1
                print(f"self-test FAILED: {expected or 'clean row'!r} got {found}")
    if not failed:
        print(f"self-test passed ({len(cases)} cases)")
    return 1 if failed else 0


def main(argv: list[str]) -> int:
    if argv == ["--self-test"]:
        return self_test()
    problems = check(ROOT)
    for problem in problems:
        print(f"correctness ledger: {problem}")
    if not problems:
        print("correctness ledger: every row cites evidence that exists")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
