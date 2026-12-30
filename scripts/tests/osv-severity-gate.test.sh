#!/usr/bin/env bash
# scripts/tests/osv-severity-gate.test.sh
#
# Unit test for scripts/osv-severity-gate.sh — the severity gate the security:osv
# CI job pipes OSV-Scanner's JSON through (#2261). The gate's exit code is the
# whole pipeline's OSV verdict, so a regression here silently flips the security
# posture (a HIGH sailing through, or a LOW red-walling the train). No other
# harness covers it, so guard it directly.
#
# Each case writes a synthetic OSV-Scanner JSON blob (only the fields the gate
# reads: results[].source.path, .packages[].package, .vulnerabilities[] and
# .groups[]) and asserts the gate's exit code and, where it matters, its output.
#
# Run: bash scripts/tests/osv-severity-gate.test.sh
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GATE="$REPO_ROOT/scripts/osv-severity-gate.sh"

command -v jq >/dev/null 2>&1 || { echo "SKIP: jq not installed"; exit 0; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail=0
pass=0
check() { # check "<description>" <condition-exit-code>
  local desc="$1" rc="$2"
  if [[ "$rc" -eq 0 ]]; then
    pass=$((pass + 1))
  else
    echo "  FAIL: $desc"
    fail=$((fail + 1))
  fi
}

# run_gate <json-file> — runs the gate, captures combined output + exit code
# into the globals $OUT and $RC (never aborts the test under `set -e`).
# The expiry warning reads packages/*/osv-scanner.toml under OSV_SUPPRESSION_ROOT; point
# it at an empty tree by default so the repo's real suppression dates never leak into
# these cases (the dedicated expiry cases below override it).
mkdir -p "$TMP/no-suppressions"
run_gate() {
  local fixture="$1"
  set +e
  OUT="$(OSV_SUPPRESSION_ROOT="${OSV_SUPPRESSION_ROOT:-$TMP/no-suppressions}" sh "$GATE" "$fixture" 2>&1)"
  RC=$?
  set -e
}

# A one-package, one-group OSV result. $1 max_severity (CVSS string, "" = unscored),
# $2 db_specific label, $3 package name.
one_group() { # one_group <max_severity> <label> <pkg>
  local max_severity="$1" label="$2" pkg="$3"
  cat <<JSON
{"results":[{"source":{"path":"packages/web/package-lock.json"},"packages":[
 {"package":{"name":"$pkg","version":"1.0.0","ecosystem":"npm"},
  "vulnerabilities":[{"id":"GHSA-x","database_specific":{"severity":"$label"}}],
  "groups":[{"ids":["GHSA-x"],"max_severity":"$max_severity"}]}
]}]}
JSON
}

# --- LOW (real dompurify shape): CVSS 2.1 → WARN, exit 0 -------------------
one_group "2.1" "LOW" "dompurify" > "$TMP/low.json"
run_gate "$TMP/low.json"
check "LOW advisory warns non-blocking (exit 2)" "$([ "$RC" -eq 2 ] && echo 0 || echo 1)"
check "LOW advisory is bucketed WARN" "$(grep -q "WARN" <<<"$OUT" && echo 0 || echo 1)"

# --- MEDIUM: CVSS 5.3 → WARN, exit 2 --------------------------------------
one_group "5.3" "MODERATE" "some-pkg" > "$TMP/med.json"
run_gate "$TMP/med.json"
check "MEDIUM advisory warns non-blocking (exit 2)" "$([ "$RC" -eq 2 ] && echo 0 || echo 1)"

# --- HIGH: CVSS 7.5 → FAIL, exit 1 ----------------------------------------
one_group "7.5" "HIGH" "bad-pkg" > "$TMP/high.json"
run_gate "$TMP/high.json"
check "HIGH advisory blocks (exit 1)" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"
check "HIGH advisory is bucketed FAIL" "$(grep -q "FAIL" <<<"$OUT" && echo 0 || echo 1)"

# --- CRITICAL: CVSS 9.8 → FAIL, exit 1 ------------------------------------
one_group "9.8" "CRITICAL" "worse-pkg" > "$TMP/crit.json"
run_gate "$TMP/crit.json"
check "CRITICAL advisory blocks (exit 1)" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"

# --- Boundary: exactly 7.0 → FAIL (HIGH starts at 7.0) --------------------
one_group "7.0" "HIGH" "edge-pkg" > "$TMP/edge.json"
run_gate "$TMP/edge.json"
check "CVSS exactly 7.0 blocks (exit 1)" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"

# --- Boundary: 6.9 → WARN (still MEDIUM) ----------------------------------
one_group "6.9" "MODERATE" "just-below.json" > "$TMP/below.json"
run_gate "$TMP/below.json"
check "CVSS 6.9 warns non-blocking (exit 2)" "$([ "$RC" -eq 2 ] && echo 0 || echo 1)"

# --- Threshold pin: no label, so only the CVSS number can decide ----------
one_group "7.0" "" "unlabeled-pkg" > "$TMP/unlabeled-at.json"
run_gate "$TMP/unlabeled-at.json"
check "unlabeled CVSS 7.0 blocks (exit 1)" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"
one_group "6.9" "" "unlabeled-pkg" > "$TMP/unlabeled-below.json"
run_gate "$TMP/unlabeled-below.json"
check "unlabeled CVSS 6.9 warns non-blocking (exit 2)" "$([ "$RC" -eq 2 ] && echo 0 || echo 1)"

# --- Unscored HIGH: no CVSS but label HIGH → FAIL via fallback -------------
one_group "" "HIGH" "unscored-pkg" > "$TMP/unscored.json"
run_gate "$TMP/unscored.json"
check "unscored advisory with HIGH label blocks (exit 1)" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"

# --- Unscored LOW: no CVSS, label LOW → WARN ------------------------------
one_group "" "LOW" "unscored-low" > "$TMP/unscored-low.json"
run_gate "$TMP/unscored-low.json"
check "unscored advisory with LOW label warns non-blocking (exit 2)" "$([ "$RC" -eq 2 ] && echo 0 || echo 1)"

# --- Alias fallback: label lives on a vuln matched to the group by alias --
cat > "$TMP/alias.json" <<'JSON'
{"results":[{"source":{"path":"packages/api/uv.lock"},"packages":[
 {"package":{"name":"aliased","version":"2.0.0","ecosystem":"PyPI"},
  "vulnerabilities":[{"id":"PYSEC-1","aliases":["CVE-9999"],"database_specific":{"severity":"CRITICAL"}}],
  "groups":[{"ids":["CVE-9999"],"max_severity":""}]}
]}]}
JSON
run_gate "$TMP/alias.json"
check "unscored group matched to CRITICAL vuln by alias blocks (exit 1)" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"

# --- Mixed: one HIGH + one LOW → FAIL, and both reported -------------------
cat > "$TMP/mixed.json" <<'JSON'
{"results":[{"source":{"path":"packages/web/package-lock.json"},"packages":[
 {"package":{"name":"lowpkg","version":"1.0.0","ecosystem":"npm"},
  "vulnerabilities":[{"id":"GHSA-low","database_specific":{"severity":"LOW"}}],
  "groups":[{"ids":["GHSA-low"],"max_severity":"2.1"}]},
 {"package":{"name":"highpkg","version":"1.0.0","ecosystem":"npm"},
  "vulnerabilities":[{"id":"GHSA-high","database_specific":{"severity":"HIGH"}}],
  "groups":[{"ids":["GHSA-high"],"max_severity":"8.1"}]}
]}]}
JSON
run_gate "$TMP/mixed.json"
check "mixed HIGH+LOW blocks (exit 1)" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"
check "mixed run reports the LOW package too" "$(grep -q "lowpkg" <<<"$OUT" && echo 0 || echo 1)"
check "mixed run reports the HIGH package" "$(grep -q "highpkg" <<<"$OUT" && echo 0 || echo 1)"

# --- Clean: empty results → exit 0 (distinct from the exit-2 WARN band) ----
# A clean scan must stay green (0), NOT the yellow warning (2) that MEDIUM/LOW
# now emits — otherwise every green pipeline would show a spurious warning.
echo '{"results":[]}' > "$TMP/clean.json"
run_gate "$TMP/clean.json"
check "clean scan passes green (exit 0)" "$([ "$RC" -eq 0 ] && echo 0 || echo 1)"

# --- Fail-safe: missing file → exit 1 -------------------------------------
run_gate "$TMP/does-not-exist.json"
check "missing results file fails safe (exit 1)" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"

# --- Fail-safe: empty file → exit 1 ---------------------------------------
: > "$TMP/empty.json"
run_gate "$TMP/empty.json"
check "empty results file fails safe (exit 1)" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"

# --- Fail-safe: malformed JSON → exit 1 -----------------------------------
echo 'not json {{{' > "$TMP/garbage.json"
run_gate "$TMP/garbage.json"
check "malformed JSON fails safe (exit 1)" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"

# --- Suppression-expiry warning (#4391) -----------------------------------
# A fixture tree with one entry of each interesting age, evaluated against a pinned
# "today" of 2026-12-01: expiring in 10 days (warns), 40 days out (silent), already
# expired (reported as EXPIRED), and an `ignoreUntil` in the api-style IgnoredVulns
# table 5 days out (warns, proving both keys and both packages are covered).
mkdir -p "$TMP/exp/packages/web" "$TMP/exp/packages/api" "$TMP/exp/packages/scheduler"
cat > "$TMP/exp/packages/web/osv-scanner.toml" <<'TOML'
[[PackageOverrides]]
name = "soon-pkg"
version = "1.0.0"
ecosystem = "npm"
ignore = true
effectiveUntil = 2026-12-11
reason = "expires in 10 days"

[[PackageOverrides]]
name = "later-pkg"
version = "1.0.0"
ecosystem = "npm"
ignore = true
effectiveUntil = 2027-01-10
reason = "expires in 40 days"

[[PackageOverrides]]
name = "gone-pkg"
version = "1.0.0"
ecosystem = "npm"
ignore = true
effectiveUntil = 2026-11-20
reason = "already expired"
TOML
cat > "$TMP/exp/packages/api/osv-scanner.toml" <<'TOML'
[[IgnoredVulns]]
id = "GHSA-ignored-soon"
ignoreUntil = 2026-12-06
reason = "expires in 5 days"
TOML
printf '# no suppressions\n' > "$TMP/exp/packages/scheduler/osv-scanner.toml"

OSV_SUPPRESSION_ROOT="$TMP/exp" OSV_TODAY=2026-12-01 run_gate "$TMP/clean.json"
check "expiry warning does not change a clean exit (exit 0)" "$([ "$RC" -eq 0 ] && echo 0 || echo 1)"
check "a suppression expiring in 10 days is warned about" "$(grep -q 'soon-pkg.*10d' <<<"$OUT" && echo 0 || echo 1)"
check "an api ignoreUntil expiring in 5 days is warned about" "$(grep -q 'GHSA-ignored-soon.*ignoreUntil.*5d' <<<"$OUT" && echo 0 || echo 1)"
check "a suppression 40 days out is not warned about" "$(grep -q 'later-pkg' <<<"$OUT" && echo 1 || echo 0)"
check "an already-expired suppression is flagged EXPIRED" "$(grep -q 'gone-pkg.*EXPIRED' <<<"$OUT" && echo 0 || echo 1)"

# An expired suppression stops suppressing, so its advisory reaches the gate and a
# HIGH one still fails the run — the warning is additive, never a substitute.
OSV_SUPPRESSION_ROOT="$TMP/exp" OSV_TODAY=2026-12-01 run_gate "$TMP/high.json"
check "HIGH advisory still blocks with the expiry warning active (exit 1)" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"
check "the warning is printed on a blocking run too" "$(grep -q 'soon-pkg' <<<"$OUT" && echo 0 || echo 1)"

# Nothing in range: no warning noise at all.
OSV_SUPPRESSION_ROOT="$TMP/exp" OSV_TODAY=2026-10-01 run_gate "$TMP/clean.json"
check "no warning when every suppression is more than 30 days out" "$(grep -q 'WARNING' <<<"$OUT" && echo 1 || echo 0)"

# --- No-arg usage → exit 3 (hard block, NOT the exit-2 warning band) -------
# A usage error must never be mistaken for the non-blocking MEDIUM/LOW warning
# the CI job allows to fail — so it exits 3, outside the allow_failure list.
set +e
sh "$GATE" >/dev/null 2>&1
NOARG_RC=$?
set -e
check "no-arg invocation exits 3 (usage, hard block)" "$([ "$NOARG_RC" -eq 3 ] && echo 0 || echo 1)"

# --- --findings mode, for scripts/check-release-cves.py (#5628) -------------
findings() { set +e; OUT="$(sh "$GATE" --findings "$1" 2>/dev/null)"; RC=$?; set -e; }
one_group "5.3" "MODERATE" "some-pkg" > "$TMP/f.json"
findings "$TMP/f.json"
check "--findings exits 0 and reports a WARN at the default threshold" "$([ "$RC" -eq 0 ] && jq -e '.[0].bucket == "WARN" and .[0].names == ["GHSA-x"]' <<<"$OUT" >/dev/null && echo 0 || echo 1)"
OSV_SEVERITY_THRESHOLD=MEDIUM findings "$TMP/f.json"
check "--findings honors OSV_SEVERITY_THRESHOLD" "$(jq -e '.[0].bucket == "FAIL"' <<<"$OUT" >/dev/null && echo 0 || echo 1)"
one_group "" "MODERATE" "unscored-mod" > "$TMP/f-mod.json"
OSV_SEVERITY_THRESHOLD=MEDIUM findings "$TMP/f-mod.json"
check "--findings ranks an unscored MODERATE at MEDIUM" "$(jq -e '.[0].bucket == "FAIL"' <<<"$OUT" >/dev/null && echo 0 || echo 1)"
OSV_SEVERITY_THRESHOLD=MEDIUM run_gate "$TMP/f.json"
check "the gate mode ignores the threshold and still only warns" "$([ "$RC" -eq 2 ] && echo 0 || echo 1)"
echo '{"results":null}' > "$TMP/null.json"
findings "$TMP/null.json"
check "--findings reads results:null as none" "$([ "$RC" -eq 0 ] && [ "$OUT" = "[]" ] && echo 0 || echo 1)"
echo '{}' > "$TMP/nores.json"
findings "$TMP/nores.json"
check "--findings refuses a file without results" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"
findings "$TMP/absent.json"
check "--findings refuses a missing file" "$([ "$RC" -eq 1 ] && echo 0 || echo 1)"

echo ""
if [[ "$fail" -eq 0 ]]; then
  echo "osv-severity-gate.test.sh: all $pass checks passed"
  exit 0
else
  echo "osv-severity-gate.test.sh: $fail failed, $pass passed"
  exit 1
fi
