#!/bin/sh
# Usage: scripts/github-release-notes.sh <tag> <CHANGELOG.md> [owner]
#        scripts/github-release-notes.sh --self-test
#
# Prints the GitHub Release body for <tag>: the same summary release:create puts
# on the GitLab Release (scripts/release-page-summary.sh), then a footer naming
# the multi-arch images, the Helm chart, the cosign check and the GitLab Release.
# The summary is capped below GitHub's 125,000-character body limit (a byte count
# is never below the character count) with a pointer to the GitLab Release (#5371).
# POSIX sh + awk only: release:github runs on alpine.
set -eu

here="$(dirname "$0")"
# shellcheck disable=SC2016  # backticks below are literal Markdown fences
build() { # tag changelog owner
  tag="$1"; changelog="$2"; owner="$3"
  version="${tag#v}"
  CAP="${GH_NOTES_CAP:-120000}"
  gl="https://gitlab.com/trueppm/trueppm/-/releases/${tag}"
  summary="$(sh "$here/release-page-summary.sh" "$version" "$changelog")"
  if [ -z "$summary" ]; then
    summary="See [CHANGELOG.md](https://gitlab.com/trueppm/trueppm/-/blob/${tag}/CHANGELOG.md) for release notes."
  fi
  summary="$(printf '%s\n' "$summary" | LC_ALL=C awk -v cap="$CAP" -v url="$gl" '
    { n += length($0) + 1; if (n > cap) { cut = 1; exit } print }
    END { if (cut) print "\n_Release notes truncated; see the [GitLab Release](" url ") for the full text._" }')"
  printf '**TruePPM %s**\n\n%s\n\n---\n\n' "$tag" "$summary"
  printf '**Container images** (`linux/amd64`, `linux/arm64`)\n\n```\nghcr.io/%s/api:%s\nghcr.io/%s/web:%s\n```\n\n' \
    "$owner" "$version" "$owner" "$version"
  printf '**Helm chart**\n\n```\nhelm install trueppm oci://ghcr.io/%s/charts/trueppm --version %s\n```\n\n' "$owner" "$version"
  printf '**Verify the signature**\n\n```\ncosign verify --certificate-identity-regexp %s --certificate-oidc-issuer https://gitlab.com ghcr.io/%s/api:%s\n```\n\n' \
    "'.*gitlab.com.*'" "$owner" "$version"
  printf '[GitLab Release](%s) | [CHANGELOG.md](https://github.com/%s/trueppm/blob/%s/CHANGELOG.md)\n' "$gl" "$owner" "$tag"
}

if [ "${1:-}" = "--self-test" ]; then
  t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
  fail() { echo "SELF-TEST FAILED: github-release-notes.sh: $*" >&2; exit 1; }
  printf '%s\n' '# Changelog' '' '## [9.9.9] - 2026-01-01' '' 'Summary line.' '' '### Added' '- x' > "$t/CL.md"
  out="$(build v9.9.9 "$t/CL.md" trueppm)"
  for want in 'Summary line.' 'ghcr.io/trueppm/api:9.9.9' 'ghcr.io/trueppm/web:9.9.9' 'linux/amd64' 'linux/arm64' \
    'oci://ghcr.io/trueppm/charts/trueppm --version 9.9.9' 'cosign verify' 'releases/v9.9.9' 'blob/v9.9.9/CHANGELOG.md'; do
    case "$out" in *"$want"*) ;; *) fail "body lacks: $want" ;; esac
  done
  # No dated section -> link fallback.
  out="$(build v8.8.8 "$t/CL.md" trueppm)"
  case "$out" in *'for release notes.'*) ;; *) fail "no fallback line" ;; esac
  # Cap.
  big="$(printf '%0400d' 0 | tr 0 x)"
  { printf '## [7.7.7] - 2026-01-01\n\n'; i=0; while [ "$i" -lt 50 ]; do printf '%s\n\n' "$big"; i=$((i+1)); done; } > "$t/BIG.md"
  out="$(GH_NOTES_CAP=2000 build v7.7.7 "$t/BIG.md" trueppm)"
  case "$out" in *truncated*) ;; *) fail "no truncation notice" ;; esac
  case "$out" in *ghcr.io/trueppm/web:7.7.7*) ;; *) fail "footer lost on truncation" ;; esac
  [ "$(printf '%s' "$out" | LC_ALL=C wc -c)" -lt 4500 ] || fail "capped body too large"
  echo "github-release-notes.sh self-test passed"
  exit 0
fi

tag="${1:?usage: github-release-notes.sh <tag> <CHANGELOG.md> [owner]}"
build "$tag" "${2:?changelog path}" "${3:-trueppm}"
