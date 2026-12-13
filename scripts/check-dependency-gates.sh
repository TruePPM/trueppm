#!/usr/bin/env bash
# check-dependency-gates.sh — every dependency-write surface resolves a
# dependency-authoring gate (#3196).
#
# A surface gated on the wrong predicate (or none) was point-fixed three times
# (#3053 canvas, #3143 drawer + board card, #3142 outline). A SURFACE is any
# non-test source file outside src/hooks/ that references a dependency mutation
# hook, or renders <ScheduleDependencyPicker> / <DependenciesTab> (the controls
# that open dependency authoring).
#
# A surface passes when, with comments stripped, it either
#   * calls canAuthorDependencies( itself, or
#   * is listed in PROP_GATED: it takes the answer as a prop, uses that prop as a
#     condition, and EVERY render site passes a value assigned from
#     canAuthorDependencies(...) in the rendering file.
# ScheduleDependencyPicker is gated by construction: it is in PICKER, and each
# file that renders it is itself a surface.
#
# Limit, stated so a green run is not over-read: the check is per file. Removing
# one of several gated branches inside a file that keeps another is not caught.
#
# Usage: check-dependency-gates.sh [--self-test]; DEP_GATES_SRC overrides the tree.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

run_check() {
  python3 - "$1" <<'PY'
import re, sys
from pathlib import Path

src = Path(sys.argv[1])
# The mutation layer, not an affordance; the server is the enforcement point.
EXEMPT_DIRS = ("hooks/", "test/")
# Gated by construction: opened only from a surface checked below.
PICKER = "features/schedule/ScheduleDependencyPicker.tsx"
# file -> (component name, gate prop)
PROP_GATED = {"features/schedule/DependenciesTab.tsx": ("DependenciesTab", "canWrite")}

SURFACE = re.compile(
    r"\buse(?:Create|Update|Delete|Add|Remove)Dependency\b"
    r"|<ScheduleDependencyPicker\b|<DependenciesTab\b"
)
CALL = re.compile(r"\bcanAuthorDependencies\s*\(")
COMMENT = re.compile(
    r"""("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|//[^\n]*|/\*.*?\*/""",
    re.S,
)

files = {}
for p in sorted(src.rglob("*.ts*")):
    rel = p.relative_to(src).as_posix()
    if rel.startswith(EXEMPT_DIRS) or re.search(r"\.(test|spec|stories)\.tsx?$", rel):
        continue
    files[rel] = COMMENT.sub(lambda m: m.group(1) or " ", p.read_text())

surfaces = {r: s for r, s in files.items() if SURFACE.search(s)}
errors = []
if not surfaces:
    errors.append("no dependency-write surface found — the pattern or the tree path is wrong")

for rel, s in surfaces.items():
    if rel == PICKER or rel in PROP_GATED or CALL.search(s):
        continue
    errors.append(f"{rel}: dependency-write surface with no canAuthorDependencies( gate")

for rel, (component, prop) in PROP_GATED.items():
    if rel not in files:
        errors.append(f"{rel}: PROP_GATED entry names a missing file")
        continue
    if not re.search(rf"!{prop}\b|\b{prop}\s*(?:&&|\?)", files[rel]):
        errors.append(f"{rel}: prop `{prop}` is never used as a condition")
    sites = 0
    for other, s in files.items():
        for m in re.finditer(rf"<{component}\b(?!Props)(.*?)/>", s, re.S):
            sites += 1
            passed = re.search(rf"\b{prop}=\{{(\w+)\}}", m.group(1))
            derived = passed and re.search(
                rf"\bconst\s+{passed.group(1)}\b[^;]*\bcanAuthorDependencies\s*\(", s
            )
            if not derived:
                errors.append(
                    f"{other}: <{component}> must pass {prop}={{x}} with x assigned from "
                    "canAuthorDependencies(...)"
                )
    if not sites:
        errors.append(f"{rel}: no <{component}> render site found — stale PROP_GATED entry")

for e in errors:
    print(f"FAIL  {e}")
if errors:
    print("See packages/web/src/lib/roles.ts canAuthorDependencies (#3196).")
    sys.exit(1)
print(f"OK: {len(surfaces)} dependency-write surfaces gated")
PY
}

self_test() {
  local tmp failed=0
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN
  mkdir -p "$tmp/features/schedule" "$tmp/hooks"
  cat >"$tmp/features/schedule/DependenciesTab.tsx" <<'TSX'
export function DependenciesTab({ canWrite }) { useCreateDependency(); return canWrite && <b />; }
TSX
  cat >"$tmp/features/Section.tsx" <<'TSX'
const canWrite = canAuthorDependencies(role);
export const S = () => <DependenciesTab canWrite={canWrite} />;
TSX
  echo 'export function useCreateDependency() {}' >"$tmp/hooks/useDependencyMutations.ts"

  expect() { # <0|1> <label>
    local rc=0
    run_check "$tmp" >/dev/null || rc=1
    if [ "$rc" != "$1" ]; then
      echo "self-test FAILED: $2 (exit $rc, want $1)"
      failed=1
    fi
  }
  expect 0 "clean tree"
  echo 'const a = useRemoveDependency(); // canAuthorDependencies(role)' >"$tmp/features/New.tsx"
  expect 1 "ungated hook caller, gate only in a comment"
  echo 'const a = useRemoveDependency(); const g = canAuthorDependencies(role);' >"$tmp/features/New.tsx"
  expect 0 "gated hook caller"
  rm "$tmp/features/New.tsx"
  echo 'export const S = () => <DependenciesTab canWrite={true} />;' >"$tmp/features/Other.tsx"
  expect 1 "render site passing an underived prop"
  rm "$tmp/features/Other.tsx"
  echo 'export function DependenciesTab({ canWrite }) { useCreateDependency(); return <b />; }' \
    >"$tmp/features/schedule/DependenciesTab.tsx"
  expect 1 "prop accepted but never used as a condition"
  [ "$failed" = 0 ] && echo "self-test OK" || return 1
}

if [ "${1:-}" = "--self-test" ]; then
  self_test
else
  run_check "${DEP_GATES_SRC:-$ROOT/packages/web/src}"
fi
