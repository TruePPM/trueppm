#!/usr/bin/env bash
# scripts/check-retired-ds-v1.sh — retired Design System v1 identifiers stay retired (#2239).
#
# check-design-system-v2.sh polices component source; nothing read the skills and
# docs, so the `brand` skill kept teaching the v1 palette and agents could code
# from it. This gate fails on the v1 identifiers anywhere an author or agent looks
# for design guidance. ZERO TOLERANCE, no baseline: the tree holds none.
#
# The current system is shell v2's p1 token family (ADR-1298): start from the `brand`
# skill. docs/design/v2-golden-standard.md describes the v1 shell only.
#
# Exempt: ADRs (any `adr/` directory, including the website's mirrored copy), which
# are dated decision records and stay as written. `SFMono-Regular` in a CSS system
# fallback stack is not the retired "SF Mono" data face and does not match.
#
# The roadmap's generated issue lists are skipped: they quote tracker titles,
# which are not design guidance and which no commit can reword. The skip applies
# to that page and its frozen per-version copies (`docs/X.Y/overview/roadmap.md`),
# and a region left open there fails.
#
# NOT scanned: anything outside .claude, docs, packages/web, packages/website and
# the root CLAUDE.md. A green run says nothing about the rest of the tree.
#
# Usage:
#   scripts/check-retired-ds-v1.sh              # scan the repo
#   scripts/check-retired-ds-v1.sh <root>       # scan <root> (self-test fixtures)
#   scripts/check-retired-ds-v1.sh --self-test  # prove the gate can still fail
#
# Runs on alpine/BusyBox in CI: find + grep -E only, no `grep --include`.
set -euo pipefail

# v1 blues, v1 data faces, "Inter only" typography, and the version name. The
# leading class keeps "pointer-only" from reading as "inter-only".
GENERATED='^packages/website/src/content/docs/([0-9]+\.[0-9]+/)?overview/roadmap\.md$'
PATTERN='#185FA5|#378ADD|SF Mono|Fira ?(Code|Mono)|(^|[^A-Za-z])Inter[- ]only|(^|[^A-Za-z])(DS|design[- ]system)[-_* ]{1,4}v1(\.[0-9]+)?($|[^0-9.]|\.($|[^0-9]))'

if [ "${1:-}" = "--self-test" ]; then
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064  # expand now, not at trap time
  trap "rm -rf '$tmp'" EXIT
  rc=0
  probe() { # <name> <expected exit> <relative path> <content>
    local dir ec
    dir="$(mktemp -d "$tmp/case.XXXXXX")"
    mkdir -p "$dir/$(dirname "$3")"
    printf '%s\n' "$4" >"$dir/$3"
    bash "$0" "$dir" >/dev/null 2>&1 && ec=0 || ec=$?
    if [ "$ec" != "$2" ]; then
      echo "SELF-TEST FAILED: $1 — expected exit $2, got $ec" >&2
      rc=1
    fi
  }
  probe "v1 primary hex in a skill" 1 .claude/skills/x/SKILL.md 'Primary is #185FA5.'
  probe "v1 info hex, lowercase, in web source" 1 packages/web/src/a.ts "const c = '#378add';"
  probe "v1 version name in the root CLAUDE.md" 1 CLAUDE.md 'Design System v1.0 tokens'
  page='packages/website/src/content/docs/overview/roadmap.md'
  frozen='packages/website/src/content/docs/0.4/overview/roadmap.md'
  probe "a generated issue title is not guidance" 0 "$page" $'<!-- roadmap-issues:begin 0.4 -->\nDS v1 cleanup\n<!-- roadmap-issues:end 0.4 -->'
  probe "text after a generated region is still read" 1 "$page" $'<!-- roadmap-issues:begin 0.4 -->\n<!-- roadmap-issues:end 0.4 -->\nDS v1 applies.'
  probe "an unterminated region fails" 1 "$page" $'<!-- roadmap-issues:begin 0.4 -->\nnothing retired here'
  probe "markers elsewhere skip nothing" 1 docs/x.md $'<!-- roadmap-issues:begin 0.4 -->\nDS v1 applies.\n<!-- roadmap-issues:end 0.4 -->'
  probe "a frozen copy's generated title is not guidance" 0 "$frozen" $'<!-- roadmap-issues:begin 0.4 -->\nDS v1 cleanup\n<!-- roadmap-issues:end 0.4 -->'
  probe "text after a frozen region is still read" 1 "$frozen" $'<!-- roadmap-issues:begin 0.4 -->\n<!-- roadmap-issues:end 0.4 -->\nDS v1 applies.'
  probe "an unterminated frozen region fails" 1 "$frozen" $'<!-- roadmap-issues:begin 0.4 -->\nnothing retired here'
  probe "a non-version directory skips nothing" 1 packages/website/src/content/docs/guides/overview/roadmap.md $'<!-- roadmap-issues:begin 0.4 -->\nDS v1 applies.\n<!-- roadmap-issues:end 0.4 -->'
  probe "v1 data face in docs" 1 docs/x.md 'Monospace: SF Mono'
  probe "Fira Code in website" 1 packages/website/src/x.css "font-family: 'Fira Code';"
  probe "Inter-only claim" 1 docs/x.md 'Typography is Inter-only.'
  probe "v1 version name" 1 .claude/skills/x/SKILL.md 'Design System v1.0 applies.'
  probe "DS abbreviation" 1 packages/web/src/a.tsx '// reads as less important in DS v1.0.'
  probe "bold version name" 1 docs/x.md 'The Design System **v1.0** palette.'
  probe "hyphenated version name" 1 docs/x.md 'Follow design-system v1.'
  probe "a word ending in ds is not DS" 0 docs/x.md 'Builds v1.0 ship.'
  probe "DS v2 is current" 0 docs/x.md 'DS v2, design-system v2, Design System **v2.0**.'
  probe "ADR keeps its history" 0 docs/adr/0001-x.md 'Primary was #185FA5.'
  probe "pointer-only is not Inter-only" 0 packages/web/src/a.ts '// a pointer-only affordance'
  probe "system fallback stack" 0 packages/website/src/x.css 'font-family: ui-monospace, SFMono-Regular;'
  probe "brand identity v1.0 is not DS v1" 0 packages/web/brand/README.md 'Brand & identity system v1.0'
  probe "installed dependencies are skipped" 0 packages/web/node_modules/p/a.md '#185FA5'
  [ "$rc" = 0 ] && echo "retired-ds-v1 self-test: OK"
  exit "$rc"
fi

cd "${1:-$(dirname "$0")/..}"

roots=()
for d in .claude docs packages/web packages/website CLAUDE.md; do
  if [ -e "$d" ]; then roots+=("$d"); fi
done
if [ "${#roots[@]}" = 0 ]; then
  echo "retired-ds-v1: nothing to scan under $(pwd)" >&2
  exit 2
fi

# Generated, installed and per-machine paths are pruned: they are gitignored, and
# a gate must not turn red on a file no commit can change.
files="$(find "${roots[@]}" \
  \( -name node_modules -o -name dist -o -name coverage -o -name playwright-report \
     -o -name test-results -o -name blob-report -o -name .astro -o -name .vite \
     -o -name worktrees -o -name adr \) -prune -o \
  -type f \( -name '*.md' -o -name '*.mdx' -o -name '*.ts' -o -name '*.tsx' -o -name '*.js' \
     -o -name '*.mjs' -o -name '*.cjs' -o -name '*.css' -o -name '*.json' -o -name '*.html' \
     -o -name '*.svg' -o -name '*.sh' \) \
  ! -name settings.local.json ! -name package-lock.json -print)"

hits=""
tmpbody="$(mktemp)"
trap 'rm -f "$tmpbody"' EXIT
while IFS= read -r f; do
  [ -n "$f" ] || continue
  body="$f"
  if [[ "$f" =~ $GENERATED ]]; then
    # Generated regions are blanked, not removed, so line numbers still point right.
    body="$tmpbody"
    awk '/^<!-- roadmap-issues:begin /{skip=1} {print skip ? "" : $0} /^<!-- roadmap-issues:end /{skip=0}
         END {exit skip ? 3 : 0}' "$f" >"$body" || {
      [ "$?" = 3 ] || exit 2
      hits="$hits$f: a roadmap-issues:begin marker has no end marker"$'\n'
    }
  fi
  # grep exits 1 for "no match" and >1 for a real error; only the latter is fatal.
  out="$(grep -niE -- "$PATTERN" "$body")" || { [ "$?" = 1 ] || exit 2; }
  [ -z "$out" ] || out="$f:${out//$'\n'/$'\n'$f:}"
  if [ -n "$out" ]; then hits="$hits$out"$'\n'; fi
done <<<"$files"

if [ -n "$hits" ]; then
  echo "retired-ds-v1: retired Design System v1 identifiers found:" >&2
  printf '%s' "$hits" | cut -c1-160 >&2
  echo "Use the current sources instead: the brand skill and ADR-1298 (docs/design/v2-golden-standard.md covers the v1 shell only)." >&2
  exit 1
fi
echo "retired-ds-v1: OK"
