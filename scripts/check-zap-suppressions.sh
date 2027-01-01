#!/usr/bin/env bash
# scripts/check-zap-suppressions.sh — every ZAP suppression states why (#4241).
#
# .zap/api-scan.conf is the only way a finding of the nightly DAST scan is
# silenced. A line that lowers a rule (IGNORE, INFO or OUTOFSCOPE) must be
# preceded, in the comment block directly above it, by "# Reason: <text>" with at
# least 30 characters of text. Same discipline as check-sonar-exclusions.sh.
#
# It also checks that every log the scan script writes is a CI artifact: a scan
# that dies early is only diagnosable from the log it left behind.
#
# Usage:
#   scripts/check-zap-suppressions.sh              # check .zap/api-scan.conf
#   scripts/check-zap-suppressions.sh <file>       # check <file>
#   scripts/check-zap-suppressions.sh --self-test  # prove the gate can still fail
set -euo pipefail

check() {
  awk -F'\t' '
    /^[[:space:]]*$/ { reason = 0; next }
    /^#/ {
      if ($0 ~ /^# Reason: /) { text = $0; sub(/^# Reason: +/, "", text); if (length(text) >= 30) reason = 1 }
      next
    }
    {
      if ($2 != "IGNORE" && $2 != "INFO" && $2 != "OUTOFSCOPE" && $2 != "WARN" && $2 != "FAIL") {
        printf "%s:%d: not `<id><TAB><IGNORE|INFO|OUTOFSCOPE|WARN|FAIL><TAB>...`\n", FILENAME, FNR; bad = 1
      } else if ($2 != "WARN" && $2 != "FAIL" && !reason) {
        printf "%s:%d: rule %s is suppressed with no `# Reason:` above it\n", FILENAME, FNR, $1; bad = 1
      }
      reason = 0
    }
    END { exit bad }
  ' "$1"
}

logs_uploaded() { # <scan script> <ci file>
  local log job rc=0
  job="$(awk '/^api:zap:/{on=1; next} /^[^ #]/{on=0} on' "$2")"
  for log in $(grep -oE '\$out/[A-Za-z0-9_.-]+\.log' "$1" | sed 's|.*/||' | sort -u); do
    if ! grep -qE -- "^ +- ${log//./\\.}\$" <<<"$job"; then
      echo "$2: api:zap does not upload $log"
      rc=1
    fi
  done
  return "$rc"
}

if [ "${1:-}" = "--self-test" ]; then
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064  # expand now, not at trap time
  trap "rm -rf '$tmp'" EXIT
  rc=0
  probe() { # <name> <expected exit> <printf format>
    local ec
    # shellcheck disable=SC2059  # the argument is the format
    printf "$3" >"$tmp/case.conf"
    check "$tmp/case.conf" >/dev/null 2>&1 && ec=0 || ec=$?
    if [ "$ec" != "$2" ]; then
      echo "SELF-TEST FAILED: $1 — expected exit $2, got $ec" >&2
      rc=1
    fi
  }
  long='this response is intentionally cacheable by design'
  probe "reasoned ignore" 0 "# Reason: ${long}\n10015\tIGNORE\t(x)\n"
  probe "reason above a longer comment block" 0 "# Reason: ${long}\n# more detail\n10015\tIGNORE\t(x)\n"
  probe "bare ignore" 1 "10015\tIGNORE\t(x)\n"
  probe "bare info downgrade" 1 "10015\tINFO\t(x)\n"
  probe "bare out-of-scope" 1 "10015\tOUTOFSCOPE\thttp://x\n"
  probe "token reason" 1 "# Reason: false positive\n10015\tIGNORE\t(x)\n"
  probe "one reason does not cover two rules" 1 "# Reason: ${long}\n10015\tIGNORE\t(x)\n10016\tIGNORE\t(y)\n"
  probe "a blank line detaches the reason" 1 "# Reason: ${long}\n\n10015\tIGNORE\t(x)\n"
  probe "raising a rule needs no reason" 0 "10015\tFAIL\t(x)\n"
  probe "spaces instead of tabs" 1 "10015 IGNORE (x)\n"
  printf 'x >"$out/a.log"\n' >"$tmp/scan.sh"
  printf 'api:zap:\n    paths:\n      - a.log\n' >"$tmp/ci.yml"
  logs_uploaded "$tmp/scan.sh" "$tmp/ci.yml" >/dev/null || { echo "SELF-TEST FAILED: uploaded log" >&2; rc=1; }
  printf 'api:zap:\n    paths:\n      - b.log\nother:\n      - a.log\n' >"$tmp/ci.yml"
  ! logs_uploaded "$tmp/scan.sh" "$tmp/ci.yml" >/dev/null || { echo "SELF-TEST FAILED: missing log" >&2; rc=1; }
  [ "$rc" = 0 ] && echo "zap-suppressions self-test: OK"
  exit "$rc"
fi

conf="${1:-$(dirname "$0")/../.zap/api-scan.conf}"
if [ ! -f "$conf" ]; then
  echo "zap-suppressions: $conf is missing" >&2
  exit 2
fi
check "$conf"
if [ -z "${1:-}" ]; then
  root="$(dirname "$0")/.."
  logs_uploaded "$root/scripts/ci/zap-api-scan.sh" "$root/.gitlab-ci.yml"
fi
echo "zap-suppressions: OK"
