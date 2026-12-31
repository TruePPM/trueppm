#!/usr/bin/env bash
# scripts/tests/helm-sentinel-schema-experimental.test.sh
#
# Guards #3778 gap 2: the maturity of the external-Sentinel path is stated in
# packages/helm/values.schema.json, on the `valkey.sentinel` object and on each
# of its six keys, not only in a `values.yaml` comment that `helm show values`
# and schema-driven tooling never see. Sentinel was experimental in 0.4 and is
# supported from 0.5 (#5253), so every `description` says both, and the parent
# names what the CI drill does not cover (your own Sentinels). Nothing else
# re-checks the schema's prose, so a regeneration or a tidy-up that drops a
# description, or brings back the wording from before the drill passed, would
# otherwise ship with a green pipeline.
#
# No cluster, no `helm template` needed — this only reads JSON. Wired into the
# `scripts:test` job (python:3.11-slim, which already installs jq for
# helm-celery-probe-overrides.test.sh) rather than helm:template, because it
# asserts schema metadata that never reaches a rendered manifest.
#
# Run: bash scripts/tests/helm-sentinel-schema-experimental.test.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCHEMA="$REPO_ROOT/packages/helm/values.schema.json"

pass=0
fail_count=0
check() { # check "<description>" <0-or-1: condition true>
  local desc="$1" ok="$2"
  if [ "$ok" -eq 1 ]; then
    pass=$((pass + 1))
  else
    echo "  FAIL: $desc"
    fail_count=$((fail_count + 1))
  fi
  return 0
}
die() { echo "FAIL: $*" >&2; exit 1; }

[ -f "$SCHEMA" ] || die "$SCHEMA not found"
command -v jq >/dev/null 2>&1 || die "jq not on PATH — this test cannot run without it"

python3 -c "import json; json.load(open('$SCHEMA'))" \
  || die "$SCHEMA is not valid JSON — every other check below would be meaningless"

# The six keys the issue named. Hard-coded rather than derived from the schema's
# own `properties` listing on purpose: deriving the key list from the same file
# whose content this test polices would let a key that got silently REMOVED from
# `properties` (taking its maturity description with it) pass by vacuously
# iterating over zero keys instead of failing loud.
SENTINEL_KEYS=(enabled nodes masterName password sentinelPassword tls)

# --- 0. Self-check the extraction path before trusting any verdict below ----
# A jq filter typo could return an empty string for every path and fail every
# check regardless of the real schema — prove the walker resolves a key that
# everyone agrees exists first.
known_desc="$(jq -r '.properties.valkey.properties.sentinel.properties.enabled.description // "MISSING"' "$SCHEMA")"
check "schema walker resolves valkey.sentinel.enabled.description" \
  "$([ "$known_desc" != "MISSING" ] && echo 1 || echo 0)"

STATUS="Experimental in 0.4, supported from 0.5"
# Wording that was true only before the drill passed inside its window (#5253).
STALE='not (yet )?(been )?(verified|exercised|passed)|shape may'

check_desc() { # check_desc "<label>" "<description>"
  local label="$1" desc="$2"
  case "$desc" in
    *"$STATUS"*) check "$label description states '$STATUS'" 1 ;;
    *) check "$label description states '$STATUS' (got: '$desc')" 0 ;;
  esac
  if grep -qiE "$STALE" <<<"$desc"; then
    check "$label description carries no pre-drill caveat (got: '$desc')" 0
  else
    check "$label description carries no pre-drill caveat" 1
  fi
}

# --- 1. The parent `sentinel` object states the status and the remaining limit
parent_desc="$(jq -r '.properties.valkey.properties.sentinel.description // ""' "$SCHEMA")"
check_desc "valkey.sentinel" "$parent_desc"
case "$parent_desc" in
  *"validate a failover on yours"*) check "valkey.sentinel parent description names the untested part" 1 ;;
  *) check "valkey.sentinel parent description names the untested part (got: '$parent_desc')" 0 ;;
esac

# --- 2. Every one of the six child keys states the same status ---------------
for key in "${SENTINEL_KEYS[@]}"; do
  desc="$(jq -r --arg k "$key" '.properties.valkey.properties.sentinel.properties[$k].description // ""' "$SCHEMA")"
  check_desc "valkey.sentinel.$key" "$desc"
done

# --- 3. additionalProperties: false still holds ------------------------------
# Not this test's main subject, but a schema that stopped being closed would
# let a 7th key appear that nobody described.
closed="$(jq -r '.properties.valkey.properties.sentinel.additionalProperties' "$SCHEMA")"
check "valkey.sentinel stays additionalProperties: false" \
  "$([ "$closed" = "false" ] && echo 1 || echo 0)"

if [ "$fail_count" -gt 0 ]; then
  echo "helm-sentinel-schema-experimental: ${fail_count} failed, ${pass} passed"
  exit 1
fi
echo "helm-sentinel-schema-experimental: ${pass} checks passed"
