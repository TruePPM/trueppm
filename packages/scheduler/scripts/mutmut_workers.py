#!/usr/bin/env python3
"""Print how many mutmut workers this container can actually run.

mutmut's default worker count is ``os.cpu_count()``, which reports the host's
cores and ignores a cgroup CPU quota. On a runner whose container gets 6 cores
of a 16-core host (job 19060704193 printed ``os.cpu_count 16`` and
``cgroup cpu.max 600000 100000``), mutmut forks 16 workers onto 6 cores. Every
test then runs ~2.5x slower, more mutants cross mutmut's per-mutant timeout
(15x the covering tests' time), and each timeout costs that full 15x: the
engine shard spent over half its mutant phase in those stalls (#2468).

The answer is the smaller of the CPU affinity set and the cgroup v2 quota
(``cpu.max``: ``<quota> <period>``, or ``max <period>`` when unlimited), rounded
up and never below 1. A runner with no quota keeps today's worker count.

Usage::

    python scripts/mutmut_workers.py            # prints e.g. 6
    python scripts/mutmut_workers.py --self-test
"""

from __future__ import annotations

import math
import os
import sys
from pathlib import Path

CGROUP_CPU_MAX = Path("/sys/fs/cgroup/cpu.max")


def worker_count(affinity: int, cpu_max: str | None) -> int:
    """Return the worker count for ``affinity`` CPUs under a ``cpu.max`` value.

    Args:
        affinity: CPUs this process may be scheduled on.
        cpu_max: Contents of cgroup v2 ``cpu.max``, or None when the file is
            absent (cgroup v1, or not Linux). An unparseable value is treated
            as no quota: the worker count must never be the reason a run
            measures nothing.

    Returns:
        ``min(affinity, ceil(quota / period))``, at least 1.
    """
    limit = max(1, affinity)
    if cpu_max is None:
        return limit
    parts = cpu_max.split()
    if len(parts) != 2 or parts[0] == "max":
        return limit
    try:
        quota, period = int(parts[0]), int(parts[1])
    except ValueError:
        return limit
    if quota <= 0 or period <= 0:
        return limit
    return max(1, min(limit, math.ceil(quota / period)))


def _self_test() -> int:
    cases = [
        ((16, "600000 100000"), 6),
        ((16, "max 100000"), 16),
        ((16, None), 16),
        ((4, "800000 100000"), 4),
        ((16, "150000 100000"), 2),
        ((16, "50000 100000"), 1),
        ((16, "garbage"), 16),
        ((16, "x 100000"), 16),
        ((16, "0 100000"), 16),
        ((0, None), 1),
    ]
    for (affinity, cpu_max), want in cases:
        got = worker_count(affinity, cpu_max)
        if got != want:
            print(f"self-test FAILED: worker_count({affinity}, {cpu_max!r}) = {got}, want {want}")
            return 1
    print(f"self-test ok ({len(cases)} cases)")
    return 0


def main(argv: list[str]) -> int:
    """Print the worker count, or run the self-test with ``--self-test``."""
    if argv[1:] == ["--self-test"]:
        return _self_test()
    if hasattr(os, "sched_getaffinity"):
        affinity = len(os.sched_getaffinity(0))
    else:  # macOS has no affinity API; local runs only.
        affinity = os.cpu_count() or 1
    cpu_max = CGROUP_CPU_MAX.read_text() if CGROUP_CPU_MAX.exists() else None
    print(worker_count(affinity, cpu_max))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
