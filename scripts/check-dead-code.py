#!/usr/bin/env python3
"""Report unused Python code in the API and scheduler with vulture (#1309).

Two levels, because vulture's confidence score is bimodal on a Django tree:

* confidence 80 and up (unused imports and arguments, unreachable code): must be
  empty once ``scripts/vulture_allowlist.py`` is applied;
* confidence 60 (unused functions, classes, attributes): mostly framework
  reflection, so only the total is held against a recorded ceiling.

Report-only: an overrun prints WARN and exits 0. ``--enforce`` makes it exit 1.
A tool that cannot run exits 3 in both modes, so it never reads as clean.

Usage: check-dead-code.py [--enforce] [--allow-missing-tool] | --self-test

See docs/harness/dead-code-duplication.md for the ratchet plan.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

VULTURE_VERSION = "2.16"
ROOT = Path(__file__).resolve().parent.parent
BASELINES = ROOT / "scripts" / "quality_baselines.json"
ALLOWLIST = ROOT / "scripts" / "vulture_allowlist.py"
TARGETS = ("packages/api/src", "packages/scheduler/src")


class ToolError(Exception):
    """vulture could not run, or ran and reported its own failure."""


def command() -> list[str]:
    """Return the pinned vulture: the installed one if it matches, else uvx."""
    exe = shutil.which("vulture")
    if exe:
        out = subprocess.run(
            [exe, "--version"], capture_output=True, text=True, check=False
        )
        if out.stdout.split()[-1:] == [VULTURE_VERSION]:
            return [exe]
    if shutil.which("uvx"):
        return ["uvx", f"vulture=={VULTURE_VERSION}"]
    raise ToolError(
        f"vulture=={VULTURE_VERSION} is not installed and uvx is not on PATH"
    )


def findings(paths: list[str], min_confidence: int, cwd: Path) -> list[str]:
    """Run vulture and return its finding lines."""
    result = subprocess.run(
        [
            *command(),
            *paths,
            "--exclude",
            "*/migrations/*",
            "--min-confidence",
            str(min_confidence),
        ],
        cwd=cwd,
        capture_output=True,
        text=True,
        check=False,
    )
    # 0 = nothing found, 3 = dead code found. Anything else is a broken run.
    if result.returncode not in (0, 3):
        raise ToolError(f"vulture exited {result.returncode}: {result.stderr.strip()}")
    return result.stdout.splitlines()


def evaluate(high: list[str], total: int, ceiling: int) -> list[str]:
    """Return one message per level that is over its baseline."""
    problems = []
    if high:
        problems.append(
            f"{len(high)} finding(s) at confidence 80+ that the allowlist does not cover"
        )
    if total > ceiling:
        problems.append(
            f"{total} findings at confidence 60, over the recorded ceiling of {ceiling}"
        )
    return problems


def scan(enforce: bool) -> int:
    ceiling = json.loads(BASELINES.read_text())["vulture_min60_findings"]
    high = findings([*TARGETS, str(ALLOWLIST)], 80, ROOT)
    total = len(findings(list(TARGETS), 60, ROOT))
    for line in high:
        print(line)
    problems = evaluate(high, total, ceiling)
    if not problems:
        print(
            f"check-dead-code: ok (confidence 80+: 0; confidence 60: {total}/{ceiling})."
        )
        if total < ceiling:
            print(
                f"check-dead-code: lower vulture_min60_findings to {total} to lock that in."
            )
        return 0
    for problem in problems:
        print(f"check-dead-code: {'FAIL' if enforce else 'WARN'}  {problem}")
    return 1 if enforce else 0


def self_test() -> int:
    """Plant dead code and confirm the real tool finds it and the verdict turns."""
    with tempfile.TemporaryDirectory() as tmp:
        Path(tmp, "planted.py").write_text(
            "import os\n\n\ndef never_called():\n    return 1\n", encoding="utf-8"
        )
        high = findings(["planted.py"], 80, Path(tmp))
        low = findings(["planted.py"], 60, Path(tmp))
    checks = {
        "planted unused import reported at 80+": any("'os'" in line for line in high),
        "planted unused function reported at 60": any(
            "never_called" in line for line in low
        ),
        "a high-confidence finding is a problem": bool(evaluate(high, 0, 0)),
        "a count over the ceiling is a problem": bool(evaluate([], 2, 1)),
        "a count at the ceiling is not": not evaluate([], 1, 1),
    }
    for name, ok in checks.items():
        print(f"SELF-TEST {'OK' if ok else 'FAILED'}: {name}")
    return 0 if all(checks.values()) else 1


def main(argv: list[str]) -> int:
    try:
        return self_test() if "--self-test" in argv else scan("--enforce" in argv)
    except ToolError as exc:
        if "--allow-missing-tool" in argv:
            print(f"check-dead-code: SKIPPED  {exc}")
            return 0
        print(f"check-dead-code: ERROR  {exc}", file=sys.stderr)
        return 3


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
