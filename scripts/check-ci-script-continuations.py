#!/usr/bin/env python3
"""Fail when a CI script line, AFTER YAML folding, starts with `&&` or `||`.

Why this exists (#5258). A folded `>` scalar joins lines with a space, except
that a MORE-indented continuation line keeps its newline. A `&& curl ...` line
indented under its predecessor therefore reached `sh` as a line of its own, and
`web:schedule-bench` failed 12 of 14 nights with
`sh: 2: Syntax error: "&&" unexpected`. YAML accepted it, `glab ci lint`
accepted it, and the job was allow_failure, so nothing named the cause.

The rule: a line whose first token is `&&` or `||` is only valid shell when the
previous line is not a complete command, i.e. it ends in a backslash or in an
operator that expects more (`&&`, `||`, `|`, `{`, `(`, `then`, `do`, `else`).
Anything else is a bare line break between a command and its continuation.

Usage:
    python3 scripts/check-ci-script-continuations.py [--file PATH ...]
    python3 scripts/check-ci-script-continuations.py --self-test

With no --file it scans `.gitlab-ci.yml` plus every `.gitlab/ci/*.yml` it
includes (a glob, so a new include is covered without editing this script).

Needs PyYAML (alpine: py3-yaml).
"""

from __future__ import annotations

import argparse
import contextlib
import io
import re
import sys
import tempfile
from pathlib import Path

import yaml

_LEAD = re.compile(r"^\s*(&&|\|\|)")
_OPEN_END = re.compile(r"(\\|&&|\|\||\||\{|\(|;|\bthen|\bdo|\belse)\s*$")


class _Loader(yaml.SafeLoader):
    """SafeLoader that tolerates GitLab's `!reference [...]` tag."""


_Loader.add_constructor("!reference", lambda loader, node: None)


def _strings(node: object, path: tuple[object, ...] = ()):
    if isinstance(node, dict):
        for key, value in node.items():
            yield from _strings(value, (*path, key))
    elif isinstance(node, list):
        for index, value in enumerate(node):
            yield from _strings(value, (*path, index))
    elif isinstance(node, str):
        yield path, node


def find_violations(text: str) -> list[str]:
    """Return one message per offending line in every script-ish key."""
    doc = yaml.load(text, Loader=_Loader)  # noqa: S506 - SafeLoader subclass
    found: list[str] = []
    for path, value in _strings(doc):
        if not any(k in path for k in ("script", "before_script", "after_script")):
            continue
        prev = ""
        for line in value.split("\n"):
            if _LEAD.match(line) and prev.strip() and not _OPEN_END.search(prev):
                where = " > ".join(str(p) for p in path)
                found.append(
                    f"{where}: line starts with an operator after a complete line: {line.strip()[:80]!r}"
                )
            if line.strip():
                prev = line
    return found


def default_files(root: Path = Path()) -> list[Path]:
    """The root pipeline file plus every file it `include:`s from `.gitlab/ci/`."""
    return [root / ".gitlab-ci.yml", *sorted((root / ".gitlab" / "ci").glob("*.yml"))]


def _self_test() -> int:
    bad_folded = "job:\n  script:\n    - >\n      timeout 60 sh -c\n      'until a\n       && b; do x; done'\n"
    good_folded = "job:\n  script:\n    - >\n      timeout 60 sh -c\n      'until a &&\n      b; do x; done'\n"
    good_backslash = (
        "job:\n  script:\n    - |\n      a \\\n        && b \\\n        || c\n"
    )
    bad_literal = "job:\n  script:\n    - |\n      a\n      || c\n"
    good_oneline = "job:\n  script:\n    - a && b || c\n"
    ref = "job:\n  script:\n    - !reference [.x, script]\n    - a\n"
    cases = [
        ("folded more-indented &&", bad_folded, True),
        ("folded && at end of line", good_folded, False),
        ("literal block with backslash", good_backslash, False),
        ("literal block bare ||", bad_literal, True),
        ("single line", good_oneline, False),
        ("!reference tag", ref, False),
    ]
    failed = 0
    for name, text, want_bad in cases:
        got_bad = bool(find_violations(text))
        status = "ok" if got_bad == want_bad else "FAIL"
        failed += status == "FAIL"
        print(f"self-test {status}: {name}")
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "ci.yml"
        path.write_text(bad_folded)
        with contextlib.redirect_stderr(io.StringIO()):
            rc = main(["--file", str(path)])
        if rc != 1:
            print("self-test FAIL: main() did not exit 1 on a bad file")
            failed += 1
        # The default scan must reach the included files, not just the root file.
        root = Path(tmp) / "repo"
        (root / ".gitlab" / "ci").mkdir(parents=True)
        (root / ".gitlab-ci.yml").write_text("job:\n  script:\n    - a\n")
        (root / ".gitlab" / "ci" / "inc.yml").write_text(bad_folded)
        with contextlib.redirect_stderr(io.StringIO()):
            rc = main(["--root", str(root)])
        if rc != 1:
            print(
                "self-test FAIL: a bad file under .gitlab/ci/ was not scanned by default"
            )
            failed += 1
        else:
            print("self-test ok: default scan covers .gitlab/ci/*.yml")
        (root / ".gitlab" / "ci" / "inc.yml").write_text(good_folded)
        with (
            contextlib.redirect_stderr(io.StringIO()),
            contextlib.redirect_stdout(io.StringIO()),
        ):
            rc = main(["--root", str(root)])
        if rc != 0:
            print("self-test FAIL: a clean tree under --root was rejected")
            failed += 1
    return 1 if failed else 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--file", action="append", help="scan only this file (repeatable)"
    )
    parser.add_argument(
        "--root", default=".", help="repo root for the default file set"
    )
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args(argv)
    if args.self_test:
        return _self_test()
    files = (
        [Path(f) for f in args.file] if args.file else default_files(Path(args.root))
    )
    violations: list[str] = []
    for path in files:
        violations += [f"{path}: {m}" for m in find_violations(path.read_text())]
    for message in violations:
        print(f"ERROR: {message}", file=sys.stderr)
    if violations:
        print(
            "A folded (`>`) scalar keeps the newline before a MORE-indented line, and a "
            "literal (`|`) block keeps every newline: end the previous line with `&&`/`||`/`\\`.",
            file=sys.stderr,
        )
        return 1
    scanned = ", ".join(str(f) for f in files)
    print(f"{scanned}: no script line starts with && or || after a complete line")
    return 0


if __name__ == "__main__":
    sys.exit(main())
