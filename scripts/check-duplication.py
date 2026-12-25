#!/usr/bin/env python3
"""Report copy-paste duplication in the web and API sources with jscpd (#1309).

Each target's duplicated-line percentage is held against the threshold recorded
in ``scripts/quality_baselines.json``.

Report-only: an overrun prints WARN and exits 0. ``--enforce`` makes it exit 1.
A tool that cannot run exits 3 in both modes, so it never reads as clean.

Usage: check-duplication.py [--enforce] [--allow-missing-tool] | --self-test

See docs/harness/dead-code-duplication.md for the ratchet plan.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

JSCPD_VERSION = "5.4.4"
ROOT = Path(__file__).resolve().parent.parent
BASELINES = ROOT / "scripts" / "quality_baselines.json"
TARGETS = {
    "web": ("packages/web/src", "typescript,tsx"),
    "api": ("packages/api/src", "python"),
}
# Tests repeat setup on purpose; migrations and the hand-kept API types are
# generated-shaped. None is duplication anyone should act on.
IGNORE = "**/migrations/**,**/*.test.ts,**/*.test.tsx,**/test/**,**/api/types.ts"


class ToolError(Exception):
    """jscpd could not run or produced no report."""


def statistics(path: Path, fmt: str) -> dict[str, float]:
    """Run the pinned jscpd over one tree and return its total statistics."""
    if not shutil.which("npx"):
        raise ToolError("npx is not on PATH")
    with tempfile.TemporaryDirectory() as out:
        result = subprocess.run(
            [
                "npx",
                "--yes",
                f"jscpd@{JSCPD_VERSION}",
                str(path),
                "--format",
                fmt,
                "--ignore",
                IGNORE,
                # The default 1mb cap silently skips apps/projects/views.py.
                "--max-size",
                "5mb",
                "--reporters",
                "json",
                "--output",
                out,
                "--exit-code",
                "0",
            ],
            # Not ROOT: npx must not resolve against a package's node_modules.
            cwd=out,
            capture_output=True,
            text=True,
            check=False,
        )
        report = Path(out, "jscpd-report.json")
        if result.returncode != 0 or not report.exists():
            raise ToolError(
                f"jscpd exited {result.returncode}: {result.stderr.strip()}"
            )
        total: dict[str, float] = json.loads(report.read_text())["statistics"]["total"]
    if not total["sources"]:
        raise ToolError(f"jscpd read no source files under {path}")
    return total


def scan(enforce: bool) -> int:
    thresholds = json.loads(BASELINES.read_text())["jscpd_percent"]
    over = False
    for name, (path, fmt) in TARGETS.items():
        total = statistics(ROOT / path, fmt)
        limit = thresholds[name]
        ok = total["percentage"] <= limit
        over = over or not ok
        verdict = "ok" if ok else ("FAIL" if enforce else "WARN")
        print(
            f"check-duplication: {verdict}  {name} {total['percentage']:.2f}% duplicated lines "
            f"(threshold {limit}%, {total['clones']} clones, {total['sources']} files)"
        )
    return 1 if over and enforce else 0


def self_test() -> int:
    """Plant a copy and confirm the real tool measures it."""
    block = "".join(
        f"    value_{i} = compute(value_{i - 1}, {i})\n" for i in range(1, 30)
    )
    with tempfile.TemporaryDirectory() as tmp:
        for name in ("one", "two"):
            Path(tmp, f"{name}.py").write_text(
                f"def {name}(value_0):\n{block}", encoding="utf-8"
            )
        total = statistics(Path(tmp), "python")
    ok = total["clones"] >= 1 and total["percentage"] > 40
    print(
        f"SELF-TEST {'OK' if ok else 'FAILED'}: planted copy measured at {total['percentage']:.1f}%"
    )
    return 0 if ok else 1


def main(argv: list[str]) -> int:
    try:
        return self_test() if "--self-test" in argv else scan("--enforce" in argv)
    except ToolError as exc:
        if "--allow-missing-tool" in argv:
            print(f"check-duplication: SKIPPED  {exc}")
            return 0
        print(f"check-duplication: ERROR  {exc}", file=sys.stderr)
        return 3


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
