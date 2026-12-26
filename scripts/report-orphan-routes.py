#!/usr/bin/env python3
"""Report API routes that no client and no doc refers to (#3662).

A REPORT, not a gate: it exits 0 however many routes it lists. A route with no
consumer is a question ("is this still wanted?"), never a reason to delete on its
own. See docs/harness/orphan-route-report.md.

Routes come from docs/api/openapi.json. A reference is the route's path, with every
parameter reduced to ``{}``, appearing in a non-test source file under
packages/{web,mobile,mcp}, in docs/ or in the published website docs.

    python3 scripts/report-orphan-routes.py               # the report
    python3 scripts/report-orphan-routes.py --ignore-docs # documented-only routes too
    python3 scripts/report-orphan-routes.py --self-test
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = "docs/api/openapi.json"
ALLOWLIST = "scripts/orphan-route-allowlist.txt"
CLIENT_DIRS = ("packages/web/src", "packages/mobile/src", "packages/mcp/src")
DOC_DIRS = ("docs", "packages/website/src/content/docs")
SUFFIXES = {".ts", ".tsx", ".js", ".py", ".md", ".mdx"}
METHODS = ("get", "post", "put", "patch", "delete")
_TEST_PART = re.compile(
    r"(^|/)(tests?|__tests__|e2e)/|\.(test|spec)\.[jt]sx?$|(^|/)test_[^/]*\.py$"
)
# A frozen docs version documents an old release, so it is not a live reference.
_FROZEN_DOCS = re.compile(r"^packages/website/src/content/docs/\d+\.\d+/")
_PARAM = re.compile(r"\$\{(?:[^{}]|\{[^{}]*\})*\}|\{[^{}\n/]*\}|<[^<>\n/]*>|(?<=/):\w+")


def normalize(text: str) -> str:
    """Collapse every spelling of a path parameter to ``{}`` and drop the API prefix."""
    return _PARAM.sub("{}", text).replace("/api/v1/", "/")


def load_routes(schema: Path) -> dict[str, list[str]]:
    paths = json.loads(schema.read_text(encoding="utf-8"))["paths"]
    return {
        p: sorted(m.upper() for m in ops if m in METHODS) for p, ops in paths.items()
    }


def load_allowlist(path: Path) -> dict[str, str]:
    """``<route>  # <reason>`` per line; a route with no reason is an error."""
    out: dict[str, str] = {}
    if not path.exists():
        return out
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        route, _, reason = line.partition("#")
        if not reason.strip():
            raise SystemExit(f"{path}:{number}: allow-list entry needs a '# reason'")
        out[route.strip()] = reason.strip()
    return out


def source_files(root: Path, dirs: tuple[str, ...]) -> list[Path]:
    listed = subprocess.run(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard", "--", *dirs],
        cwd=root,
        capture_output=True,
        text=True,
        check=False,
    )
    if listed.returncode == 0:
        names = listed.stdout.splitlines()
    else:
        names = [
            str(p.relative_to(root))
            for d in dirs
            for p in (root / d).rglob("*")
            if p.is_file()
        ]
    return [
        root / n
        for n in names
        if Path(n).suffix in SUFFIXES
        and not _TEST_PART.search(n)
        and not _FROZEN_DOCS.search(n)
    ]


def unreferenced(routes: dict[str, list[str]], corpus: str) -> list[str]:
    missing = []
    for route in sorted(routes):
        wanted = re.escape(normalize(route).rstrip("/"))
        # The next character must end the path, or a longer route would vouch for this one.
        if not re.search(wanted + r"(?!/?[\w{-])", corpus):
            missing.append(route)
    return missing


def read_corpus(root: Path, dirs: tuple[str, ...]) -> str:
    files = source_files(root, dirs)
    if not files:
        raise SystemExit(
            f"orphan-route report: no source files under {', '.join(dirs)}; refusing to report"
        )
    return normalize(
        "\n".join(f.read_text(encoding="utf-8", errors="replace") for f in files)
    )


def report(
    root: Path, *, include_docs: bool
) -> tuple[list[str], list[str], dict[str, list[str]]]:
    """``(candidates, stale allow-list entries, routes)``."""
    routes = load_routes(root / SCHEMA)
    allowed = load_allowlist(root / ALLOWLIST)
    uncalled = unreferenced(routes, read_corpus(root, CLIENT_DIRS))
    # Stale means a *client* now calls the route, or it is gone. A doc mention does not
    # count: an inbound webhook or a probe is documented because no client calls it.
    stale = sorted(set(allowed) - set(uncalled))
    missing = uncalled
    if include_docs:
        documented = read_corpus(root, DOC_DIRS)
        missing = unreferenced({r: routes[r] for r in uncalled}, documented)
    return [r for r in missing if r not in allowed], stale, routes


def self_test() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        ops = {"get": {}}
        paths = {
            f"/api/v1/{p}": ops
            for p in (
                "used/{id}/",
                "used/{id}/child/",
                "orphan/{id}/",
                "allowed/",
                "allowed-documented/",
                "allowed-called/",
                "documented/",
                "tested-only/",
                "documented-only-in-0-4/",
            )
        }
        files = {
            SCHEMA: json.dumps({"paths": paths}),
            ALLOWLIST: "/api/v1/allowed/  # inbound webhook\n"
            "/api/v1/allowed-documented/  # monitoring probe\n"
            "/api/v1/allowed-called/  # was a probe, now has a client\n"
            "/api/v1/removed/  # no longer a route\n",
            "packages/web/src/a.ts": "get(`/used/${a.id}/child/`); get(`/orphan/${id}/more/`); get('/allowed-called/')",
            "packages/mcp/src/b.py": 'f"/used/{thing_id}/"',
            "packages/web/src/a.test.ts": "'/tested-only/'",
            "packages/website/src/content/docs/0.4/old.md": "GET /api/v1/documented-only-in-0-4/",
            "docs/guide.md": "GET /api/v1/documented/ and GET /api/v1/allowed-documented/",
        }
        for name, text in files.items():
            (root / name).parent.mkdir(parents=True, exist_ok=True)
            (root / name).write_text(text, encoding="utf-8")
        got, stale, _ = report(root, include_docs=True)
        assert got == [
            "/api/v1/documented-only-in-0-4/",
            "/api/v1/orphan/{id}/",
            "/api/v1/tested-only/",
        ], got
        # Documented is not stale; called by a client, or gone, is.
        want_stale = ["/api/v1/allowed-called/", "/api/v1/removed/"]
        assert stale == want_stale, stale
        got, stale, _ = report(root, include_docs=False)
        assert "/api/v1/documented/" in got, got
        assert "/api/v1/allowed-documented/" not in got, got
        assert stale == want_stale, stale
        (root / ALLOWLIST).write_text("/api/v1/allowed/\n", encoding="utf-8")
        try:
            report(root, include_docs=True)
        except SystemExit as exc:
            assert "reason" in str(exc)
        else:
            raise AssertionError("an allow-list entry without a reason was accepted")
    print("self-test ok")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--self-test", action="store_true")
    parser.add_argument("--ignore-docs", action="store_true", help="only clients count")
    args = parser.parse_args()
    if args.self_test:
        self_test()
        return 0
    candidates, stale, routes = report(ROOT, include_docs=not args.ignore_docs)
    print(
        f"orphan-route report: {len(candidates)} of {len(routes)} routes have no reference"
    )
    for route in candidates:
        print(f"  {','.join(routes[route]):<22} {route}")
    for route in stale:
        print(f"  stale allow-list entry (a client calls it, or it is gone): {route}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
