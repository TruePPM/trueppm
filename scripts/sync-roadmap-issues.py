#!/usr/bin/env python3
"""Generate the collapsed per-release issue lists on the public roadmap page (#872).

Each ``### 0.X`` section of the roadmap holds a marked region that this script owns.
A release under ``## Shipped`` lists its closed issues. Any other release lists only
``release::committed`` issues, because the roadmap may name nothing else for a dated
milestone.

Confidential issues must never reach the page. The tracker is read **without a token**,
through the shared reader in ``scripts/lib/gitlab-issues.sh``, and every row is also
filtered on ``confidential``; a row without that field aborts the run. The page never
says that anything was left out on those grounds.

Usage:
    scripts/sync-roadmap-issues.py              # rewrite the roadmap page
    scripts/sync-roadmap-issues.py --check      # exit 1 when the page has drifted
    scripts/sync-roadmap-issues.py --self-test  # offline fixtures

Exit: 0 in step, 1 drift (--check), 3 tracker unreadable or page malformed.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import unicodedata
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parent.parent
ROADMAP = ROOT / "packages/website/src/content/docs/overview/roadmap.md"
PROJECT = "trueppm%2Ftrueppm"
API = "https://gitlab.com/api/v4"
PROJECT_URL = "https://gitlab.com/trueppm/trueppm"
COMMITTED = "release::committed"
PER_GROUP = 25

# First match wins, so each issue is listed once.
GROUPS = (
    ("Agile", {"agile", "sprints", "hybrid"}),
    ("Schedule", {"schedule", "scheduler", "gantt"}),
    ("Mobile", {"mobile", "offline"}),
    ("Platform", {"api", "web", "infrastructure", "devops"}),
    ("Resource", {"resource", "allocation"}),
    ("Hybrid bridge", {"hybrid", "killer-feature"}),
    ("Docs", {"docs", "voc-audit"}),
)

BEGIN = "<!-- roadmap-issues:begin {} -->"
END = "<!-- roadmap-issues:end {} -->"


class Unusable(Exception):
    """The page cannot be generated; never write a partial or unsafe one."""


def escape(text: str) -> str:
    """Make a tracker title inert in Markdown, MDX-style directives and HTML.

    Every ASCII punctuation character becomes a numeric entity, so none of them can
    open a tag, an expression, a directive, a table cell or a code span. GFM also
    autolinks bare addresses after entities are decoded, so a word joiner breaks
    those. Invisible control and format characters (bidi overrides and the like) are
    dropped first, so a title cannot reorder or hide the text around it.
    """
    text = " ".join(text.split())
    text = "".join(c for c in text if unicodedata.category(c) not in ("Cc", "Cf"))
    text = re.sub(r"(?i)\b(www)\.", "\\1\u2060.", text)
    text = text.replace("://", ":\u2060//").replace("@", "\u2060@\u2060")
    return "".join(
        c if c.isalnum() or c in " ,'?" or ord(c) > 127 else f"&#{ord(c)};"
        for c in text
    )


def public_rows(rows: list[dict], version: str, shipped: bool) -> list[dict]:
    """The rows that may be published for one release, newest first."""
    kept = {}
    for row in rows:
        if "confidential" not in row:
            raise Unusable(f"{version}: a tracker row has no `confidential` field")
        if row["confidential"] is not False:
            continue
        if (row.get("milestone") or {}).get("title") != version:
            continue
        if shipped and row.get("state") != "closed":
            continue
        if not shipped and COMMITTED not in row.get("labels", []):
            continue
        kept[int(row["iid"])] = row
    return [kept[iid] for iid in sorted(kept, reverse=True)]


def milestone_url(rows: list[dict], version: str) -> str:
    for row in rows:
        url = str((row.get("milestone") or {}).get("web_url", ""))
        if re.fullmatch(re.escape(PROJECT_URL) + r"/-/milestones/\d+", url):
            return url
    return f"{PROJECT_URL}/-/issues/?milestone_title={quote(version)}&state=all"


def render(version: str, rows: list[dict], shipped: bool) -> str:
    """The marked region for one release."""
    published = public_rows(rows, version, shipped)
    if shipped and not published:
        raise Unusable(f"{version}: a shipped release came back with no closed issues")
    count = f"{len(published)} issue{'' if len(published) == 1 else 's'}"
    if shipped:
        summary = f"Closed issues in the {version} milestone ({count})"
        intro = "Every group lists its newest issues first."
    else:
        summary = f"Committed for {version} ({count}, open and closed)"
        intro = (
            f"Only work committed to {version} is listed here, not the rest of the milestone. "
            "Every group lists its newest issues first."
        )
    grouped: dict[str, list[dict]] = {name: [] for name, _ in GROUPS}
    grouped["Other"] = []
    for row in published:
        labels = set(row.get("labels", []))
        name = next((name for name, wanted in GROUPS if labels & wanted), "Other")
        grouped[name].append(row)

    out = [BEGIN.format(version), "<details>", f"<summary>{summary}</summary>", ""]
    out += [
        f"{intro} [See the whole milestone on GitLab]({milestone_url(published, version)}).",
        "",
    ]
    for name, items in grouped.items():
        if not items:
            continue
        cut = f", showing {PER_GROUP}" if len(items) > PER_GROUP else ""
        out += [f"**{name}** ({len(items)}{cut})", ""]
        for row in items[:PER_GROUP]:
            labels = [escape(x) for x in sorted(row.get("labels", [])) if "::" not in x]
            suffix = f" ({', '.join(labels)})" if labels else ""
            iid = int(row["iid"])
            out.append(
                f"- [#{iid}]({PROJECT_URL}/-/issues/{iid}) {escape(row['title'])}{suffix}"
            )
        out.append("")
    out += ["</details>", END.format(version)]
    return "\n".join(out)


def releases(page: str) -> dict[str, bool]:
    """``0.X`` -> shipped, for every release section; each needs exactly one region."""
    found: dict[str, bool] = {}
    bodies: dict[str, list[str]] = {}
    part, version = "", None
    for line in page.splitlines():
        if line.startswith("## "):
            part, version = line[3:].strip(), None
        elif line.startswith("### "):
            match = re.match(r"### (\d+\.\d+)\b", line)
            version = match.group(1) if match else None
            if version:
                found[version] = part == "Shipped"
        elif version:
            bodies.setdefault(version, []).append(line)
    for version in found:
        body = bodies.get(version, [])
        for marker in (BEGIN.format(version), END.format(version)):
            if body.count(marker) != 1 or page.count(marker) != 1:
                raise Unusable(f"section {version} needs exactly one `{marker}` line")
    if not found:
        raise Unusable("no `### 0.X` release sections found")
    return found


def fetch(version: str, shipped: bool) -> list[dict]:
    """Anonymous read: no token is passed, so GitLab returns no confidential issue."""
    query = (
        f"milestone={quote(version)}&confidential=false&order_by=created_at&sort=asc"
    )
    query += "&state=closed" if shipped else f"&state=all&labels={quote(COMMITTED)}"
    script = 'source "$1"; shift; gitlab_json_list "$@"'
    reader = str(ROOT / "scripts/lib/gitlab-issues.sh")
    result = subprocess.run(
        ["bash", "-c", script, "_", reader, API, PROJECT, "", "issues", query],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode:
        raise Unusable(
            f"{version}: the tracker could not be read\n{result.stderr.strip()}"
        )
    return json.loads(result.stdout)


def generate(page: str, source) -> str:
    for version, shipped in releases(page).items():
        block = render(version, source(version, shipped), shipped)
        region = (
            re.escape(BEGIN.format(version)) + r".*?" + re.escape(END.format(version))
        )
        page = re.sub(region, lambda _m, b=block: b, page, flags=re.S)
    return page


def self_test() -> int:
    ms = {"title": "0.4", "web_url": f"{PROJECT_URL}/-/milestones/7"}
    base = {
        "confidential": False,
        "state": "closed",
        "milestone": ms,
        "labels": ["api"],
    }
    hostile = "a <script> {x} | `y` :z [l](u) www.e.com \\ # *b* \u202eflip\x07"
    rows = [
        {**base, "iid": 1, "title": "older"},
        {**base, "iid": 2, "title": hostile},
        {**base, "iid": 3, "title": "SECRET", "confidential": True},
        {**base, "iid": 4, "title": "open one", "state": "opened"},
    ]
    nxt = {**ms, "title": "0.5"}
    planned = [
        {
            **base,
            "iid": 5,
            "title": "promised",
            "milestone": nxt,
            "labels": [COMMITTED, "agile"],
        },
        {
            **base,
            "iid": 6,
            "title": "maybe",
            "milestone": nxt,
            "labels": ["release::stretch"],
        },
    ]
    page = "\n".join(
        ["## Shipped", "### 0.4 — x", BEGIN.format("0.4"), END.format("0.4")]
        + ["## Underway", "### 0.5 — y", BEGIN.format("0.5"), END.format("0.5"), ""]
    )
    data = {"0.4": rows, "0.5": planned}
    out = generate(page, lambda v, _s: data[v])
    shuffled = generate(out, lambda v, _s: list(reversed(data[v])))
    failed = []

    def expect(name: str, ok: bool) -> None:
        if not ok:
            failed.append(name)

    expect(
        "confidential issue is absent", "SECRET" not in out and "/issues/3)" not in out
    )
    expect("confidential issue is not counted", "milestone (2 issues)" in out)
    expect("idempotent and order independent", shuffled == out)
    expect("newest first", out.index("/issues/2)") < out.index("/issues/1)"))
    expect(
        "only committed work when unshipped", "promised" in out and "maybe" not in out
    )
    expect("first group wins", "**Agile** (1)" in out and "**Platform** (2)" in out)
    title = next(x for x in out.splitlines() if "/issues/2)" in x).split(") ", 1)[1]
    title = re.sub(r"&#\d+;", "", title.rsplit(" (", 1)[0])
    expect(
        "no live punctuation in a title", not set(title) & set("<>{}|`:[]()\\#*."[:-1])
    )
    expect("bare address is broken", "www\u2060" in out)
    expect(
        "invisible characters are dropped", "\u202e" not in out and "\x07" not in out
    )
    promoted = generate(
        out.replace("## Underway\n", ""), lambda v, shipped: data[v] if shipped else []
    )
    expect(
        "a section moved under Shipped lists closed issues",
        "Closed issues in the 0.5 milestone" in promoted
        and "Committed for 0.5" not in promoted,
    )
    many = [{**base, "iid": n, "title": "t"} for n in range(1, PER_GROUP + 4)]
    capped = render("0.4", many, True)
    expect(
        "cap is stated",
        f"**Platform** ({PER_GROUP + 3}, showing {PER_GROUP})" in capped,
    )
    expect("cap is applied", capped.count("\n- [#") == PER_GROUP)
    for name, call in (
        (
            "a row without `confidential` fails closed",
            lambda: render("0.4", [{"iid": 1}], True),
        ),
        ("an empty shipped release fails", lambda: render("0.4", [], True)),
        (
            "a section without markers fails",
            lambda: releases("## Shipped\n### 0.4 — x\n"),
        ),
    ):
        try:
            call()
            failed.append(name)
        except Unusable:
            pass
    for name in failed:
        print(f"SELF-TEST FAILED: {name}", file=sys.stderr)
    if not failed:
        print("sync-roadmap-issues self-test: OK")
    return 1 if failed else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.self_test:
        return self_test()
    page = ROADMAP.read_text(encoding="utf-8")
    try:
        new = generate(page, fetch)
    except Unusable as exc:
        print(f"sync-roadmap-issues: {exc}", file=sys.stderr)
        return 3
    if new == page:
        print("sync-roadmap-issues: the roadmap issue lists are in step")
        return 0
    if args.check:
        print("sync-roadmap-issues: the lists have drifted; run `make sync-roadmap`")
        return 1
    ROADMAP.write_text(new, encoding="utf-8")
    print("sync-roadmap-issues: roadmap updated")
    return 0


if __name__ == "__main__":
    sys.exit(main())
