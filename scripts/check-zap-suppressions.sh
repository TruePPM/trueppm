#!/usr/bin/env bash
# scripts/check-zap-suppressions.sh — every ZAP suppression states why, and no
# finding reaches a public log or artifact (#4241).
#
# .zap/api-scan.conf is the only way a finding of the nightly DAST scan is
# silenced. A line that lowers a rule (IGNORE, INFO or OUTOFSCOPE) must be
# preceded, in the comment block directly above it, by "# Reason: <text>" with at
# least 30 characters of text. Same discipline as check-sonar-exclusions.sh.
#
# It also checks that every log the scan script writes is a CI artifact: a scan
# that dies early is only diagnosable from the log it left behind. And because the
# project's job logs and artifacts are public, api:zap must set `access: developer`
# on its artifacts and the scanner's stdout and stderr must go to one of those logs.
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

zap_job() { awk '/^api:zap:/{on=1; next} /^[^ #]/{on=0} on' "$1"; } # <ci file>

artifacts_private() { # <ci file>
  zap_job "$1" | awk '
    /^  [^ #]/ { on = ($0 ~ /^  artifacts:/) }
    on && /^    access: developer *(#.*)?$/ { ok = 1 }
    END { exit !ok }
  ' || {
    echo "$1: api:zap artifacts need \`access: developer\` (the project is public)"
    return 1
  }
}

scanner_redirected() { # <scan script>
  # Join continuation lines, drop comments; every scanner call must end in the redirect.
  awk '
    /^[[:space:]]*#/ { next }
    { line = line $0 }
    /\\$/ { sub(/\\$/, " ", line); next }
    line ~ /zap-api-scan\.py/ {
      calls++
      if (line !~ />"\$out\/[A-Za-z0-9_.-]+\.log" 2>&1( \|\| status=\$\?)?[[:space:]]*$/) bad = 1
    }
    { line = "" }
    END { exit (bad || !calls) }
  ' "$1" || {
    echo "$1: redirect the scanner with >\"\$out/<name>.log\" 2>&1 (job logs are public)"
    return 1
  }
}

logs_uploaded() { # <scan script> <ci file>
  local log job rc=0
  job="$(zap_job "$2")"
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
  expect() { # <name> <expected exit> <function> <file>
    local ec
    "$3" "$4" >/dev/null 2>&1 && ec=0 || ec=$?
    if [ "$ec" != "$2" ]; then
      echo "SELF-TEST FAILED: $1 — expected exit $2, got $ec" >&2
      rc=1
    fi
  }
  private() { printf "$3" >"$tmp/ci.yml"; expect "$1" "$2" artifacts_private "$tmp/ci.yml"; }
  private "developer-only artifacts" 0 'api:zap:\n  artifacts:\n    access: developer\n    paths:\n      - a.log\n'
  private "no access key" 1 'api:zap:\n  artifacts:\n    paths:\n      - a.log\n'
  private "access: all" 1 'api:zap:\n  artifacts:\n    access: all\n'
  private "commented-out access" 1 'api:zap:\n  artifacts:\n    # access: developer\n    when: always\n'
  private "access outside artifacts" 1 'api:zap:\n  variables:\n    access: developer\n  artifacts:\n    when: always\n'
  private "access on another job" 1 'api:zap:\n  artifacts:\n    when: always\nother:\n  artifacts:\n    access: developer\n'
  redirected() { printf '%s\n' "$3" >"$tmp/scan.sh"; expect "$1" "$2" scanner_redirected "$tmp/scan.sh"; }
  redirected "redirected scanner" 0 'zap-api-scan.py -t x >"$out/s.log" 2>&1 || status=$?'
  redirected "redirect on a continuation line" 0 $'zap-api-scan.py -t x \\\n  -S >"$out/s.log" 2>&1'
  redirected "scanner prints to the job log" 1 $'zap-api-scan.py -t x \\\n  -S || status=$?'
  redirected "stderr left on the job log" 1 'zap-api-scan.py -t x >"$out/s.log"'
  redirected "scanner piped through tee" 1 'zap-api-scan.py -t x 2>&1 | tee "$out/s.log"'
  redirected "redirect only in a comment" 1 $'# zap-api-scan.py >"$out/s.log" 2>&1\nzap-api-scan.py -t x'
  redirected "second call not redirected" 1 $'zap-api-scan.py >"$out/s.log" 2>&1\nzap-api-scan.py -t x'
  redirected "no scanner call found" 1 'echo hello'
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
  rc=0
  logs_uploaded "$root/scripts/ci/zap-api-scan.sh" "$root/.gitlab-ci.yml" || rc=1
  artifacts_private "$root/.gitlab-ci.yml" || rc=1
  scanner_redirected "$root/scripts/ci/zap-api-scan.sh" || rc=1
  [ "$rc" = 0 ] || exit 1
fi
echo "zap-suppressions: OK"
