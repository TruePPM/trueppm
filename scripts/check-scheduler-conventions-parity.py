#!/usr/bin/env python3
"""Keep the scheduler README's rule list in step with the conventions page (#5486).

``packages/scheduler/README.md`` (the PyPI page) has a ``## Conventions`` section
and ``features/scheduler-conventions.md`` has the same sections as tables. A rule
landed on the page and not in the README (ADR-1574), and nothing noticed.

The two lists are not one-to-one, so the recorded differences are a snapshot in
``scripts/scheduler-conventions-parity.txt``:

* ``offset <section> <n>`` -- page rules minus README rules in that section;
* ``only-readme <ref>`` / ``only-page <ref>`` -- an issue or ADR that one list's
  rules cite and the other's do not.

The check fails when the tree differs from the snapshot, so a rule added to one
list only fails it. Add the rule to both. ``--update`` rewrites the snapshot, and
its diff is the reviewable statement that the difference is meant.

It cannot see an edit to the wording of a rule both lists already have.
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
README = ROOT / "packages/scheduler/README.md"
PAGE = ROOT / "packages/website/src/content/docs/features/scheduler-conventions.md"
SNAPSHOT = ROOT / "scripts/scheduler-conventions-parity.txt"
REF_RE = re.compile(r"\[(#\d+|ADR-\d+)\]")


def readme_rules(text: str) -> dict[str, list[str]]:
    """Top-level bullets of each ``**Section**`` under ``## Conventions``."""
    body = text.partition("\n## Conventions\n")[2].split("\n## ")[0]
    sections: dict[str, list[str]] = {}
    name = None
    for line in body.splitlines():
        heading = re.fullmatch(r"\*\*([^*]+)\*\*", line)
        if heading:
            name = heading[1]
            sections[name] = []
        elif name and line.startswith("- "):
            sections[name].append(line)
        elif name and sections[name] and line.startswith("  "):
            sections[name][-1] += line
    return sections


def page_rules(text: str) -> dict[str, list[str]]:
    """Table rows of each ``##`` section whose table has a ``Rule`` column."""
    sections: dict[str, list[str]] = {}
    name = None
    in_table = False
    for line in text.splitlines():
        if line.startswith("## "):
            name, in_table = line[3:], False
        elif line.startswith("| Rule "):
            in_table = True
            sections.setdefault(name or "", [])
        elif not line.startswith("|"):
            in_table = False
        elif in_table and not line.startswith("|-"):
            sections[name or ""].append(line)
    return sections


def differences(readme: str, page: str) -> list[str]:
    """The snapshot lines for these two documents."""
    r, p = readme_rules(readme), page_rules(page)
    if not r or not p:
        raise ValueError("no rule list found in the README or the conventions page")
    out = [
        f"offset {s}: {len(p.get(s, [])) - len(r.get(s, []))}" for s in sorted({*r, *p})
    ]
    refs = [
        {m for rows in d.values() for row in rows for m in REF_RE.findall(row)}
        for d in (r, p)
    ]
    out += [f"only-readme {ref}" for ref in sorted(refs[0] - refs[1])]
    out += [f"only-page {ref}" for ref in sorted(refs[1] - refs[0])]
    return out


def self_test() -> None:
    """A rule in one list only must change the result; a rule in both must not."""
    readme = "\n## Conventions\n\n**Units**\n\n- a ([#1](u))\n\n## Next\n"
    page = "## Units\n\n| Rule | x |\n|---|---|\n| a | [#1](u) |\n"
    base = differences(readme, page)
    assert base == ["offset Units: 0"], base
    more_page = page + "| b | [ADR-2](u) |\n"
    assert differences(readme, more_page) == ["offset Units: 1", "only-page ADR-2"]
    more_readme = readme.replace("\n## Next", "- c\n\n## Next")
    assert differences(more_readme, page) == ["offset Units: -1"]
    both = readme.replace("\n## Next", "- b ([ADR-2](u))\n\n## Next")
    assert differences(both, more_page) == base
    try:
        differences("", page)
    except ValueError:
        pass
    else:
        raise AssertionError("an empty rule list passed")
    print("self-test OK")


def main(argv: list[str]) -> int:
    """Compare the tree against the snapshot, or rewrite it with ``--update``."""
    if argv == ["--self-test"]:
        self_test()
        return 0
    now = differences(README.read_text("utf-8"), PAGE.read_text("utf-8"))
    header = "# Written by scripts/check-scheduler-conventions-parity.py --update.\n"
    if argv == ["--update"]:
        SNAPSHOT.write_text(header + "\n".join(now) + "\n", "utf-8")
        return 0
    recorded = [
        line
        for line in SNAPSHOT.read_text("utf-8").splitlines()
        if not line.startswith("#")
    ]
    if now == recorded:
        print(
            "OK: scheduler README and conventions page rule lists match the snapshot."
        )
        return 0
    print(
        "ERROR: the scheduler README and the conventions page rule lists moved apart."
    )
    for line in sorted(set(now) - set(recorded)):
        print(f"  now:      {line}")
    for line in sorted(set(recorded) - set(now)):
        print(f"  recorded: {line}")
    print("Add the rule to both lists. If the difference is meant, run with --update.")
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
