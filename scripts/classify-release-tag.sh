#!/bin/bash
# Usage: scripts/classify-release-tag.sh <tag>
#        scripts/classify-release-tag.sh --self-test
#
# Prints `STABLE=true` when <tag> is strictly vX.Y.Z and `STABLE=false` for
# anything else (alpha/beta/rc or any other suffix). release:github uses it to
# set the GitHub "pre-release" badge; it is the ONE place that decides what is a
# stable tag, so a future stable-only gate on the GHCR `latest` alias (today
# api:publish:manifest / web:publish:manifest move `latest` on every tag) reads
# the same answer instead of growing a second regex (#5371).
# bash (release:github installs it).
set -eu

classify() {
  # Strictly v<digits>.<digits>.<digits>: reject any character outside [0-9.v]
  # and any shape other than three dotted numeric fields.
  case "$1" in
    v*[!0-9.]*|v|v.*|v*.|v*..*|"") echo "STABLE=false"; return 0 ;;
    v[0-9]*.[0-9]*.[0-9]*) ;;
    *) echo "STABLE=false"; return 0 ;;
  esac
  rest="${1#v}"
  dots="${rest//[!.]/}"
  if [ "${#dots}" -eq 2 ]; then echo "STABLE=true"; else echo "STABLE=false"; fi
}

if [ "${1:-}" = "--self-test" ]; then
  expect() {
    got="$(classify "$1")"
    [ "$got" = "$2" ] || { echo "SELF-TEST FAILED: classify-release-tag.sh: $1 -> $got, wanted $2" >&2; exit 1; }
  }
  expect v0.5.0 STABLE=true
  expect v10.20.30 STABLE=true
  expect v0.5.0-alpha.2 STABLE=false
  expect v0.4.0-beta.1 STABLE=false
  expect v1.0.0-rc.1 STABLE=false
  expect v1.0.0+build STABLE=false
  expect v1.0 STABLE=false
  expect scheduler-v1.0.0 STABLE=false
  expect "" STABLE=false
  echo "classify-release-tag.sh self-test passed"
  exit 0
fi

[ -n "${1:-}" ] || { echo "usage: classify-release-tag.sh <tag>" >&2; exit 2; }
classify "$1"
