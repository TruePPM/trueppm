#!/usr/bin/env bash
#
# Refresh the vendored Semgrep rule packs under .semgrep/.
#
# The security:semgrep CI job runs fully offline against these vendored packs
# instead of pulling `--config p/<pack>` live from the Semgrep registry on every
# run. Vendoring removes the registry fetch from the CI hot path (it was the
# pipeline's largest tail-variance source — see #1639) and pins the exact rules
# that gate a given commit, so a registry-side rule change can no longer fail an
# otherwise-green MR.
#
# Keep this pack list in lockstep with the `--config` flags in
# .gitlab-ci.yml (security:semgrep). If you add/remove a pack here, mirror it
# there, and vice-versa.
#
# Run this on a documented cadence (e.g. each dot-release, alongside the
# dependency/digest refresh) to pick up upstream rule improvements:
#
#     scripts/update-semgrep-rules.sh
#     git add .semgrep && git commit -m "chore(ci): refresh vendored Semgrep rule packs"
#
# `--self-test` runs offline against a stubbed curl (also run by CI's
# lint:semgrep-freshness job and `make semgrep-freshness-check`).
# SEMGREP_REFRESH_ROOT overrides the directory that .semgrep/ is written under.
#
set -euo pipefail

PACKS=(default react django typescript javascript)
DEST=".semgrep"
BASE="https://semgrep.dev/c/p"

# -f: fail on HTTP error so a registry hiccup doesn't write a truncated pack.
# --proto '=https' --tlsv1.2: refuse any non-HTTPS URL, including a redirect
# that tries to downgrade to plaintext http, so the rules can't be swapped in
# transit.
fetch() {
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSL "$@"
}

# Sanity check that a download is a rules document, not an error page or JSON.
is_rules() {
  grep -q '^rules:' <<<"$(head -1 "$1")"
}

refresh() {
  local root pack url out bytes
  root="${SEMGREP_REFRESH_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
  cd "$root"
  mkdir -p "$DEST"

  for pack in "${PACKS[@]}"; do
    echo "fetching p/${pack} …"
    url="${BASE}/${pack}"
    out="${DEST}/${pack}.yml"
    fetch "$url" -o "$out"
    if ! is_rules "$out"; then
      # WORKAROUND for the registry CDN's behavior as observed on 2026-12-08
      # (#5315): it caches one copy per Accept-Encoding value, and some copies of
      # a pack are JSON while the `br` one is YAML. Ask once more for that copy.
      # No --compressed: a body that really is brotli-encoded stays undecoded and
      # fails the check below. Accepting JSON instead would rewrite the vendored
      # files' format, which is out of scope. Remove this once the CDN is fixed.
      echo "  p/${pack}: response does not start with 'rules:'; retrying once with Accept-Encoding: br"
      fetch -H 'Accept-Encoding: br' "$url" -o "$out"
      if ! is_rules "$out"; then
        echo "error: ${out} does not start with 'rules:' — aborting" >&2
        exit 1
      fi
      echo "  p/${pack}: used the Accept-Encoding: br fallback"
    fi
    bytes=$(wc -c < "$out")
    echo "  wrote ${out} (${bytes} bytes)"
  done

  # Stamp the refresh date: scripts/check-semgrep-freshness.sh (CI job
  # lint:semgrep-freshness) reads it, because shallow clones and checkout mtimes
  # cannot say when the packs were fetched (#3103).
  date -u +%Y-%m-%d > "${DEST}/REFRESHED"

  echo "done. Review the diff, then commit .semgrep/."
}

# Offline: a stub curl on PATH and a temp root, so neither the network nor the
# real .semgrep/ is touched.
self_test() {
  local me t rc n
  me="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
  t="$(mktemp -d)"
  # shellcheck disable=SC2064 # expand $t now: it is local to this function
  trap "rm -rf '$t'" EXIT
  mkdir "$t/bin"
  # STUB_PLAIN / STUB_BR name the pack that gets JSON on the plain / br request.
  cat > "$t/bin/curl" <<'STUB'
#!/usr/bin/env bash
echo "$*" >> "$STUB_LOG"
out="" url="" br=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift ;;
    -H) if [ "$2" = "Accept-Encoding: br" ]; then br=1; fi; shift ;;
    https://*) url="$1" ;;
  esac
  shift
done
bad="${STUB_PLAIN:-}"
if [ "$br" -eq 1 ]; then bad="${STUB_BR:-}"; fi
if [ "${url##*/}" = "$bad" ]; then
  echo '{"rules": []}' > "$out"
else
  printf 'rules:\n- id: stub\n' > "$out"
fi
STUB
  chmod +x "$t/bin/curl"

  fail() { echo "self-test FAILED: $1" >&2; cat "$t/out" >&2; exit 1; }
  runit() { # runit <pack bad on plain> <pack bad on br>
    rm -rf "$t/root"; mkdir "$t/root"; : > "$t/curl.log"
    rc=0
    env "PATH=$t/bin:$PATH" "STUB_LOG=$t/curl.log" "STUB_PLAIN=$1" "STUB_BR=$2" \
      "SEMGREP_REFRESH_ROOT=$t/root" bash "$me" > "$t/out" 2>&1 || rc=$?
  }
  count() { grep -c -- "$1" "$t/curl.log" || true; }

  # 1. YAML first time: one request per pack, no retry.
  runit "" ""
  [ "$rc" -eq 0 ] || fail "clean run exited $rc"
  n="$(wc -l < "$t/curl.log" | tr -d ' ')"
  [ "$n" = "${#PACKS[@]}" ] || fail "clean run made $n requests"
  [ "$(count 'Accept-Encoding')" = 0 ] || fail "clean run retried"

  # 2. JSON first, YAML on the br retry: one hardened retry, then carry on.
  runit typescript ""
  [ "$rc" -eq 0 ] || fail "fallback run exited $rc"
  [ "$(count 'Accept-Encoding: br')" = 1 ] || fail "expected exactly one br retry"
  [ "$(count '/typescript ')" = 2 ] || fail "expected two requests for typescript"
  grep -q -- "^--proto =https --proto-redir =https --tlsv1.2 -fsSL .*/p/typescript " \
    <<<"$(grep -- 'Accept-Encoding: br' "$t/curl.log")" \
    || fail "retry lost the curl hardening or targeted another pack"
  is_rules "$t/root/.semgrep/typescript.yml" || fail "retry did not write the pack"
  [ -f "$t/root/.semgrep/javascript.yml" ] || fail "script did not continue after the fallback"
  [ -f "$t/root/.semgrep/REFRESHED" ] || fail "fallback run did not stamp REFRESHED"
  grep -q 'used the Accept-Encoding: br fallback' "$t/out" || fail "fallback was not logged"

  # 3. Bad both times: non-zero with the existing error, no third try, no stamp.
  runit typescript typescript
  [ "$rc" -ne 0 ] || fail "two bad responses exited 0"
  grep -q "typescript.yml does not start with 'rules:'" "$t/out" || fail "missing error message"
  [ "$(count '/typescript ')" = 2 ] || fail "expected exactly two requests for typescript"
  [ "$(count '/javascript ')" = 0 ] || fail "script continued past a bad pack"
  [ ! -f "$t/root/.semgrep/REFRESHED" ] || fail "a failed refresh stamped REFRESHED"

  echo "update-semgrep-rules self-test ok"
}

case "${1:-}" in
  --self-test) self_test ;;
  *) refresh ;;
esac
