#!/usr/bin/env python3
"""Run a memory-hungry pre-push step one worktree at a time (#3959).

`make pre-push` fans out with -j, and several worktrees pushing at once stacked
their tsc and eslint processes until one was OOM-killed. The lock lives in the
git common directory, so every worktree of this clone shares it. It is a kernel
flock: it is released when this process exits, however it exits, so there is no
stale lock to clean up.

Usage: heavy-lock.py COMMAND [ARG...]   (TRUEPPM_HEAVY_LOCK overrides the path)
"""

from __future__ import annotations

import fcntl
import os
import subprocess
import sys


def lock_path() -> str:
    override = os.environ.get("TRUEPPM_HEAVY_LOCK")
    if override:
        return override
    common = subprocess.check_output(
        ["git", "rev-parse", "--git-common-dir"], text=True
    ).strip()
    return os.path.join(common, "heavy-gate.lock")


def main(argv: list[str]) -> int:
    if not argv:
        print("usage: heavy-lock.py COMMAND [ARG...]", file=sys.stderr)
        return 2
    with open(lock_path(), "a") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            print(
                f"waiting for another worktree to finish its heavy step before: {' '.join(argv)}",
                flush=True,
            )
            fcntl.flock(handle, fcntl.LOCK_EX)
        code = subprocess.call(argv)
    if code < 0:
        print(
            f"killed by signal {-code} (out of memory?): {' '.join(argv)}",
            file=sys.stderr,
        )
        return 128 - code
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
