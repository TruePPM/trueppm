#!/usr/bin/env bash
# scripts/eval-plugin-dir.sh — assemble the plugin `claude plugin eval` runs against
# (#4876, ported from macrodream/blueprint) and print its path.
#
# The behavioral eval suite lives at the repository root, in `evals/`. The CLI only
# accepts an eval directory below a plugin, so this builds a throwaway plugin named
# `trueppm` around it: a generated manifest, copies of .claude/agents and
# .claude/skills, and a copy of evals/.
#
# An eval workspace has no `.claude/`, so an agent that is told to read
# `.claude/skills/<name>/SKILL.md` would find nothing. Where an agent and a skill share a
# name (completeness-check), the live SKILL.md is appended to the assembled agent copy.
#
# Usage:
#   scripts/eval-plugin-dir.sh [<out-dir>]   # prints <out-dir>/trueppm (default: a new mktemp -d)
#   scripts/eval-plugin-dir.sh --self-test
#
# Exit codes: 0 assembled (the plugin path is the only stdout line); 1 a precondition
# failed; 2 usage error.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MARKER=".eval-plugin-dir"

die() { echo "eval-plugin-dir: $*" >&2; exit 1; }

# The single place that knows where the agents and skills live today.
copy_components() { # <repo-root> <plugin-dir>
  cp -R "$1/.claude/agents" "$2/agents"
  cp -R "$1/.claude/skills" "$2/skills"
  local agent name
  for agent in "$2"/agents/*.md; do
    name="$(basename "$agent" .md)"
    [ -f "$2/skills/$name/SKILL.md" ] || continue
    {
      printf '\n## The procedure\n\n'
      printf 'This workspace has no .claude/ directory: do not look for the skill file named above.\n'
      printf 'It is reproduced in full below.\n\n'
      cat "$2/skills/$name/SKILL.md"
    } >> "$agent"
  done
}

abs_dir() { (cd "$1" && pwd -P); }

assemble() { # <repo-root> <out-dir>
  local root="$1" out="$2" plugin version links
  [ -d "$root/.claude/agents" ] || die "no .claude/agents/ under $root"
  [ -d "$root/.claude/skills" ] || die "no .claude/skills/ under $root"
  [ -d "$root/evals" ] || die "no evals/ under $root: nothing to evaluate"
  compgen -G "$root/.claude/agents/*.md" >/dev/null || die "no agent files in $root/.claude/agents/"
  # A symlink would be copied as a link and point back into the checkout; the
  # assembled plugin must be self-contained.
  links="$(find "$root/.claude/agents" "$root/.claude/skills" "$root/evals" -type l)"
  [ -z "$links" ] || die "symlinks are not supported in an assembled plugin: $links"

  mkdir -p "$out"
  out="$(abs_dir "$out")"
  root="$(abs_dir "$root")"
  case "$out/" in
    "$root/") die "<out-dir> must not be the repository root" ;;
    "$root/.claude/"* | "$root/evals/"*) die "<out-dir> must not be inside .claude/ or evals/ (the copy would recurse)" ;;
  esac

  plugin="$out/trueppm"
  if [ -e "$plugin" ]; then
    # Only ever remove a directory this script made.
    [ -f "$plugin/$MARKER" ] || die "$plugin exists and was not made by this script; refusing to replace it"
    rm -rf "$plugin"
  fi
  mkdir -p "$plugin/.claude-plugin"
  : > "$plugin/$MARKER"
  copy_components "$root" "$plugin"
  cp -R "$root/evals" "$plugin/evals"
  rm -rf "$plugin/evals/results"
  version="$(git -C "$root" describe --always --dirty 2>/dev/null || echo unknown)"
  cat > "$plugin/.claude-plugin/plugin.json" <<JSON
{
  "name": "trueppm",
  "description": "TruePPM gate skills and agents, assembled for claude plugin eval",
  "version": "0.0.0-eval+${version//[^A-Za-z0-9.-]/-}",
  "author": { "name": "TruePPM" }
}
JSON
  printf '%s\n' "$plugin"
}

self_test() {
  local tmp rc=0 out status
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$tmp'" EXIT
  mkdir -p "$tmp/repo/.claude/agents" "$tmp/repo/.claude/skills/s1" "$tmp/repo/evals/g/c1/graders"
  printf -- '---\nname: a1\ndescription: x. Do not use for y.\n---\nbody\n' > "$tmp/repo/.claude/agents/a1.md"
  printf -- '---\nname: s1\ndescription: x\n---\nbody\n' > "$tmp/repo/.claude/skills/s1/SKILL.md"
  mkdir -p "$tmp/repo/.claude/skills/a1"
  echo "procedure-marker" > "$tmp/repo/.claude/skills/a1/SKILL.md"
  printf -- '---\ntags: [core]\n---\nhi\n' > "$tmp/repo/evals/g/c1/prompt.md"
  mkdir -p "$tmp/repo/evals/results/old" && : > "$tmp/repo/evals/results/old/stale.json"

  expect() { # <label> <want-exit> <cmd...>
    local label="$1" want="$2"; shift 2
    status=0; out="$("$@" 2>"$tmp/err")" || status=$?
    if [ "$status" -ne "$want" ]; then
      echo "SELF-TEST FAIL: $label (wanted exit $want, got $status: $(cat "$tmp/err"))" >&2; rc=1; return 1
    fi
    echo "SELF-TEST OK: $label"
  }

  if expect "a well-formed tree assembles" 0 assemble "$tmp/repo" "$tmp/out"; then
    local p="$out" bad=0
    [ "$p" = "$(abs_dir "$tmp/out")/trueppm" ] || { echo "SELF-TEST FAIL: printed path '$p'" >&2; bad=1; }
    grep -q '"name": "trueppm"' "$p/.claude-plugin/plugin.json" || { echo "SELF-TEST FAIL: manifest name is not trueppm" >&2; bad=1; }
    for f in agents/a1.md skills/s1/SKILL.md evals/g/c1/prompt.md; do
      if [ ! -f "$p/$f" ] || [ -L "$p/$f" ]; then echo "SELF-TEST FAIL: $f missing or a symlink" >&2; bad=1; fi
    done
    grep -q procedure-marker "$p/agents/a1.md" || { echo "SELF-TEST FAIL: the same-named skill was not appended to the agent" >&2; bad=1; }
    [ ! -e "$p/evals/results" ] || { echo "SELF-TEST FAIL: stale evals/results/ was copied" >&2; bad=1; }
    if [ "$bad" -eq 0 ]; then echo "SELF-TEST OK: manifest named trueppm; agents, skills, evals copied as files"; else rc=1; fi
  fi
  expect "re-assembling over its own output replaces it" 0 assemble "$tmp/repo" "$tmp/out" || true
  mkdir -p "$tmp/foreign/trueppm"
  expect "a foreign trueppm/ directory is never replaced" 1 assemble "$tmp/repo" "$tmp/foreign" || true
  expect "an out-dir inside evals/ is refused" 1 assemble "$tmp/repo" "$tmp/repo/evals/build" || true
  mv "$tmp/repo/evals" "$tmp/evals.aside"
  expect "a tree with no evals/ is refused" 1 assemble "$tmp/repo" "$tmp/out2" || true
  mv "$tmp/evals.aside" "$tmp/repo/evals"
  ln -s ../a1.md "$tmp/repo/.claude/skills/s1/link.md"
  expect "a symlink in the components is refused" 1 assemble "$tmp/repo" "$tmp/out3" || true

  if [ "$rc" -eq 0 ]; then echo "SELF-TEST PASSED: eval-plugin-dir"; fi
  exit "$rc"
}

case "${1:-}" in
  --self-test) self_test ;;
  -h | --help) sed -n '2,20p' "$0"; exit 0 ;;
  -*) echo "usage: $0 [<out-dir>] | --self-test" >&2; exit 2 ;;
  "") assemble "$REPO_ROOT" "$(mktemp -d)" ;;
  *) assemble "$REPO_ROOT" "$1" ;;
esac
