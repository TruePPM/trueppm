#!/usr/bin/env python3
"""Record the digests of a built ``dist/`` and check them before it is uploaded.

The PyPI build jobs run ``record`` right after they build. It writes
``SHA256SUMS`` into the directory, one ``<sha256>  <file>`` line per sdist and wheel, and
prints it, so the job log keeps a copy too. The matching publish job runs ``verify`` on
the artifact it received, before it signs or uploads anything.

``verify`` compares the set of files as well as their contents: ``twine upload`` is given
globs, so a file that was not built has to fail here just as a changed one does. An
attestation is made by the publish job itself, after this check, so one that is already
there fails too.

Usage:  dist_digests.py record|verify DIR
Exit:   0 recorded or equal, 1 a mismatch or an unusable directory, 2 bad usage

Standard library only: the publish job installs nothing but its hash-pinned tools.
"""

from __future__ import annotations

import hashlib
import sys
from pathlib import Path

SUMS = "SHA256SUMS"
UPLOADED = ("*.tar.gz", "*.whl")


def digests(dist: Path) -> dict[str, str]:
    """SHA-256 of every file the publish job's globs would pick up, by file name."""
    files = sorted(f for pattern in UPLOADED for f in dist.glob(pattern))
    return {f.name: hashlib.sha256(f.read_bytes()).hexdigest() for f in files}


def record(dist: Path) -> str | None:
    """Write ``SHA256SUMS``; return what is wrong, or ``None``."""
    found = digests(dist)
    for pattern in UPLOADED:
        if not list(dist.glob(pattern)):
            return f"{dist} holds no {pattern}: nothing was built"
    text = "".join(f"{digest}  {name}\n" for name, digest in found.items())
    (dist / SUMS).write_text(text, encoding="utf-8")
    print(text, end="")
    return None


def verify(dist: Path) -> str | None:
    """Compare ``dist`` with its ``SHA256SUMS``; return what is wrong, or ``None``."""
    sums = dist / SUMS
    if not sums.is_file():
        return f"{sums} is missing: the build job did not record its digests"
    recorded = {}
    for line in sums.read_text(encoding="utf-8").splitlines():
        digest, _, name = line.partition("  ")
        recorded[name] = digest
    if not recorded:
        return f"{sums} is empty"
    found = digests(dist)
    for name in sorted(recorded.keys() | found.keys()):
        if name not in found:
            return f"{name} was built but is not in {dist}"
        if name not in recorded:
            return f"{name} is in {dist} but was not recorded by the build job"
        if found[name] != recorded[name]:
            return f"{name} has digest {found[name]}, the build job recorded {recorded[name]}"
    early = sorted(f.name for f in dist.glob("*.attestation"))
    if early:
        return f"{early[0]} is in {dist} before this job signed anything"
    print(f"OK: {len(found)} files in {dist} equal the digests the build job recorded.")
    return None


def main(argv: list[str]) -> int:
    commands = {"record": record, "verify": verify}
    if len(argv) != 2 or argv[0] not in commands or not Path(argv[1]).is_dir():
        print("usage: dist_digests.py record|verify DIR", file=sys.stderr)
        return 2
    problem = commands[argv[0]](Path(argv[1]))
    if problem is not None:
        print(f"ERROR: {problem}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
