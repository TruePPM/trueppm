#!/usr/bin/env python3
"""Every install in a job that feeds a PyPI upload is hash-verified.

What a publish job uploads is whatever its ``needs:`` handed it, so the jobs that build
those files follow the same rule as the publish job: a package is installed only when its
hash is known in advance. Work that needs anything else (a smoke test at open version
ranges, say) goes in a job of its own that exports no artifact.

Which jobs are read
  A job is a sink when it declares ``PYPI_ID_TOKEN``. The rule covers every sink and,
  through ``needs:`` entries that take artifacts, every job upstream of one.

What is read in each
  ``before_script``, ``script`` and ``after_script``, including what ``extends:`` and
  ``!reference`` bring in, and every ``scripts/*.sh`` or ``scripts/*.py`` they run.

What is accepted
  * ``pip install`` / ``uv pip install`` with ``--require-hashes``, or with ``--no-index``
    and ``--no-deps`` together (a file already on disk);
  * ``uv sync`` with ``--frozen`` or ``--locked`` (which checks the hashes in ``uv.lock``)
    plus ``--no-install-project`` and ``--no-build``, so that no build backend is fetched;
  * ``npm ci``, which checks the hashes in ``package-lock.json``;
  * ``python -m build`` with ``--no-isolation``.
  Any other spelling of those tools, and ``uv add``, ``uv build``, ``uv run``, ``uv tool``,
  ``uvx``, ``pip wheel``, ``pip download``, ``pipx``, ``npm install`` and ``npx``, is a
  violation.

What an upload needs
  A job that runs ``twine upload`` runs ``scripts/ci/dist_digests.py verify`` first, so it
  uploads the files the build job recorded.

The parse is by line and indentation, like the other CI gates, so it needs no YAML
package. The self-test is ``scripts/tests/check-publish-artifact-installs.test.sh``.

Usage:  check-publish-artifact-installs.py [ROOT] | --self-test
Exit:   0 clean, 1 violation, 2 nothing to check (no sink found)
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

SECTIONS = ("before_script", "script", "after_script")
JOB = re.compile(r"^([.\w][\w.:-]*):\s*(?:&\S+)?\s*$")
REFERENCE = re.compile(r"!reference\s*\[\s*([^,\]\s]+)\s*,\s*(\w+)\s*\]")
# A script being run, not one a message tells the reader to run.
SCRIPT_FILE = re.compile(
    r"(?:^|[\s;&|(])(?:bash|sh|python[\d.]*|source|\.)\s+[^\s;]*?(scripts/[\w./-]+\.(?:sh|py))\b",
    re.M,
)

# Each command's tail, up to the shell operator that ends it.
TAIL = r"(?P<args>[^;&|)\"']*)"
PIP = re.compile(r"\bpip[0-9.]*[\"']?\s+(?:--?[\w-]+\s+)*install\b" + TAIL)
SYNC = re.compile(r"\buv\s+sync\b" + TAIL)
BUILD = re.compile(r"(?<![\w-])-m\s+build\b" + TAIL)
OTHER = re.compile(
    r"\buv\s+(?:add|build|run|tool)\b|\buvx\b|\bpipx\b|\bpyproject-build\b"
    r"|\bpip[0-9.]*[\"']?\s+(?:--?[\w-]+\s+)*(?:wheel|download)\b"
    r"|\bnpm\s+(?:install|i|exec)\b|\bnpx\b"
)
UPLOAD = re.compile(r"\btwine\s+upload\b")
VERIFY = re.compile(r"\bdist_digests\.py\s+verify\b")


def logical_lines(text: str) -> list[str]:
    """The lines of a script: comments dropped first, then continuations joined."""
    lines, held = [], ""
    for raw in text.splitlines():
        if not held and raw.lstrip().startswith("#"):
            continue
        if raw.rstrip().endswith("\\"):
            held += raw.rstrip()[:-1] + " "
            continue
        lines.append((held + raw).strip())
        held = ""
    return [*lines, held.strip()] if held.strip() else lines


def violations(text: str) -> list[str]:
    """The lines of ``text`` that install something without checking its hash."""
    bad = []
    for line in logical_lines(text):
        line = re.sub(r"\s#\s.*$", "", line)
        ok = not OTHER.search(line)
        for found in PIP.finditer(line):
            flags = found["args"].split()
            ok &= "--require-hashes" in flags or {"--no-index", "--no-deps"} <= set(
                flags
            )
        for found in SYNC.finditer(line):
            flags = set(found["args"].split())
            ok &= bool(flags & {"--frozen", "--locked"})
            ok &= {"--no-install-project", "--no-build"} <= flags
        for found in BUILD.finditer(line):
            ok &= "--no-isolation" in found["args"].split()
        if not ok:
            bad.append(line)
    return bad


def uploads_unverified(text: str) -> bool:
    """Whether ``text`` uploads files before it has compared them with their digests."""
    for line in logical_lines(text):
        if VERIFY.search(line):
            return False
        if UPLOAD.search(line):
            return True
    return False


def ci_jobs(root: Path) -> dict[str, dict[str, str]]:
    """Every top-level block of the CI files, as ``{job: {key: raw text}}``."""
    jobs: dict[str, dict[str, str]] = {}
    includes = sorted((root / ".gitlab" / "ci").glob("*.yml"))
    for path in [root / ".gitlab-ci.yml", *includes]:
        block: dict[str, str] | None = None
        key = ""
        for raw in path.read_text(encoding="utf-8").splitlines():
            if raw and not raw[0].isspace() and not raw.startswith("#"):
                match = JOB.match(raw)
                block = jobs.setdefault(match[1], {}) if match else None
                key = ""
            elif block is not None:
                match = re.match(r"^  ([\w-]+):(.*)$", raw)
                if match:
                    key = match[1]
                    block[key] = match[2] + "\n"
                elif key:
                    block[key] += raw + "\n"
    return jobs


def uncommented(text: str) -> str:
    return "\n".join(
        line for line in text.splitlines() if not line.lstrip().startswith("#")
    )


def inherited(jobs: dict[str, dict[str, str]], job: str, key: str) -> str:
    """``key`` of ``job``, taken from the last ``extends:`` parent when it sets none."""
    block = jobs.get(job, {})
    if key in block:
        return block[key]
    for parent in reversed(
        re.findall(r"[.\w][\w.:-]*", uncommented(block.get("extends", "")))
    ):
        if text := inherited(jobs, parent, key):
            return text
    return ""


def artifact_needs(jobs: dict[str, dict[str, str]], job: str) -> list[str]:
    """The jobs whose artifacts ``job`` downloads through ``needs:``."""
    names = []
    text = uncommented(inherited(jobs, job, "needs"))
    for entry in re.split(r"^\s*-\s+", text, flags=re.M)[1:]:
        match = re.match(r"(?:\{\s*)?(?:job:\s*)?[\"']?([\w.:-]+)", entry)
        if match and not re.search(r"\bartifacts:\s*false\b", entry):
            names.append(match[1])
    inline = re.match(r"\s*\[(.*)\]", text)
    return names + (re.findall(r"[\w.:-]+", inline[1]) if inline else [])


def commands(jobs: dict[str, dict[str, str]], job: str) -> str:
    """Everything the job's shell runs, with ``!reference`` entries expanded."""

    def expand(text: str, depth: int = 0) -> str:
        if depth > 9:
            return text
        return REFERENCE.sub(
            lambda m: "\n" + expand(jobs.get(m[1], {}).get(m[2], ""), depth + 1), text
        )

    return "\n".join(expand(inherited(jobs, job, key)) for key in SECTIONS)


def scan(root: Path) -> tuple[list[str], list[str]]:
    """``(jobs read, violations)``."""
    jobs = ci_jobs(root)
    queue = [
        name for name in jobs if "PYPI_ID_TOKEN:" in inherited(jobs, name, "id_tokens")
    ]
    read: list[str] = []
    bad: list[str] = []
    while queue:
        job = queue.pop(0)
        if job in read or job not in jobs:
            continue
        read.append(job)
        queue += artifact_needs(jobs, job)
        text = commands(jobs, job)
        # Each list item starts a new command, so its dash is not part of one.
        shell = re.sub(r"^\s*-\s+(?:\|\s*$)?[\"']?", "", text, flags=re.M)
        bad += [f"{job}: {line}" for line in violations(shell)]
        if uploads_unverified(shell):
            bad.append(f"{job}: twine upload without dist_digests.py verify before it")
        files = SCRIPT_FILE.findall("\n".join(logical_lines(shell)))
        seen: set[str] = set()
        while files:
            name = files.pop(0)
            path = root / name
            if name in seen or not path.is_file():
                continue
            seen.add(name)
            body = path.read_text(encoding="utf-8")
            bad += [f"{job}: {name}: {line}" for line in violations(body)]
            files += SCRIPT_FILE.findall("\n".join(logical_lines(body)))
    return read, bad


def main(argv: list[str]) -> int:
    here = Path(__file__).resolve().parent
    if argv == ["--self-test"]:
        suite = here / "tests" / "check-publish-artifact-installs.test.sh"
        return subprocess.run(["bash", str(suite)], check=False).returncode
    read, bad = scan(Path(argv[0]) if argv else here.parent)
    if not read:
        print("ERROR: no job declares PYPI_ID_TOKEN; the CI file was not understood.")
        return 2
    for line in bad:
        print(f"VIOLATION: {line}")
    if bad:
        print(
            "These jobs feed a PyPI upload, so every install in them is hash-verified: pin it"
            " in .gitlab/ci/publish-build.in, or move the step to a job with no artifacts."
            " An upload job compares its files with the recorded digests first."
        )
        return 1
    print(f"OK: every install is hash-verified in {', '.join(read)}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
