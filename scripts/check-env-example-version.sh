#!/usr/bin/env bash
# scripts/check-env-example-version.sh — .env.example must pin the latest stable
# release in APP_VERSION.
#
# Why: the README's production recipe starts with `cp .env.example .env`, and the
# file shipped `APP_VERSION=latest`, which is the newest tag of any kind, alphas
# included. A pinned version goes stale at the next cut unless something checks.
#
# The source of truth is the newest CHANGELOG.md section with no pre-release
# suffix, not `git tag`: CI clones are shallow and need not carry tags, and on the
# release commit the tag does not exist yet. release.sh writes both the section
# and APP_VERSION in that one commit (stable cuts only).
#
# Usage:  scripts/check-env-example-version.sh [--self-test]
# Exit:   0 they agree · 1 they do not, or either cannot be read

set -euo pipefail

SELF="${BASH_SOURCE[0]}"
REPO_ROOT="$(cd "$(dirname "$SELF")/.." && pwd)"

scan() { # scan <changelog> <env-example>
  local changelog="$1" envfile="$2" stable lines
  stable="$(sed -n 's/^## \[\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)\].*/\1/p' "$changelog" \
    | sort -t. -k1,1n -k2,2n -k3,3n | tail -n 1)"
  if [[ -z "$stable" ]]; then
    echo "ERROR: no stable release section ('## [X.Y.Z]') found in $changelog." >&2
    return 1
  fi
  # Every assignment, so a second line cannot override the checked one.
  lines="$(grep -E '^[[:space:]]*(export[[:space:]]+)?APP_VERSION[[:space:]]*[=:]' "$envfile" || true)"
  if [[ "$lines" != "APP_VERSION=${stable}" ]]; then
    echo "ERROR: $envfile must carry exactly one line, APP_VERSION=${stable} (the latest stable" >&2
    echo "  release in $changelog). Found: ${lines:-no APP_VERSION line}" >&2
    return 1
  fi
  echo "OK: $envfile pins the latest stable release, ${stable}."
}

self_test() {
  local tmp failed=0
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN
  printf '## [Unreleased]\n## [0.11.0-alpha.1] - d\n## [0.10.0] - d\n## [0.9.3] - d\n' > "$tmp/log"

  _case() { # _case <name> <pass|fail> <env contents>
    local got=pass
    printf '%b' "$3" > "$tmp/env"
    scan "$tmp/log" "$tmp/env" >/dev/null 2>&1 || got=fail
    if [[ "$got" != "$2" ]]; then
      echo "SELF-TEST FAILED: $1 (expected $2, got $got)" >&2
      failed=1
    fi
  }
  _case "latest stable, compared numerically" pass 'APP_VERSION=0.10.0\n'
  _case "older stable" fail 'APP_VERSION=0.9.3\n'
  _case "newer pre-release" fail 'APP_VERSION=0.11.0-alpha.1\n'
  _case "latest tag" fail 'APP_VERSION=latest\n'
  _case "no active line" fail '#   APP_VERSION=0.10.0\n'
  _case "a second line overrides" fail 'APP_VERSION=0.10.0\nAPP_VERSION=latest\n'
  printf '## [0.1.0-alpha.1] - d\n' > "$tmp/log"
  _case "only pre-releases" fail 'APP_VERSION=0.1.0-alpha.1\n'

  [[ $failed -eq 0 ]] && echo "self-test OK"
  return $failed
}

case "${1:-}" in
  --self-test) self_test ;;
  "") scan "$REPO_ROOT/CHANGELOG.md" "$REPO_ROOT/.env.example" ;;
  *) echo "usage: $SELF [--self-test]" >&2; exit 1 ;;
esac
