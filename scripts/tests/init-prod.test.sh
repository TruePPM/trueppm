#!/usr/bin/env bash
# scripts/tests/init-prod.test.sh — run init-prod.sh in a throwaway directory with
# a stub `docker` first on PATH. It never talks to a real daemon.
#
# The default TLS path (letsencrypt) needs a real domain to run for real, so no
# deploy drill covers it, and a comment inside its backslash-continued
# `docker run` shipped: bash -n and shellcheck both accept that construct. Only
# looking at the arguments docker actually receives catches it.
#
# Run: bash scripts/tests/init-prod.test.sh

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

fail=0
pass=0
check() { # check "<description>" <exit-code>
  if [[ "$2" -eq 0 ]]; then pass=$((pass + 1)); else echo "  FAIL: $1"; fail=$((fail + 1)); fi
  return 0
}

mkdir -p "$TMP/bin"
cat > "$TMP/bin/docker" <<'STUB'
#!/usr/bin/env bash
# One line per invocation, arguments separated by '|'.
(IFS='|'; printf '%s\n' "$*") >> "$DOCKER_LOG"
if [[ "${STUB_UP_FAILS:-}" == 1 && "$1" == compose ]]; then exit 17; fi
exit 0
STUB
chmod +x "$TMP/bin/docker"

# A directory holding the script, its templates and the shipped .env.example,
# filled the way the README says to.
mkinstall() { # mkinstall <dir>
  mkdir -p "$1/nginx"
  cp "$REPO_ROOT/init-prod.sh" "$1/"
  cp "$REPO_ROOT/nginx/app.conf.template" "$REPO_ROOT/nginx/app-http.conf.template" "$1/nginx/"
  cp "$REPO_ROOT/.env.example" "$1/.env"
  set_env "$1" DB_PASSWORD stub-db-password-0123456789
  set_env "$1" REDIS_PASSWORD stub-redis-password-0123456789
  set_env "$1" SECRET_KEY stub-secret-key-0123456789-0123456789-abcdef
}
set_env() { # set_env <dir> <key> <value>
  local tmp="$1/.env.tmp"
  grep -v -E "^[[:space:]]*#?[[:space:]]*$2=" "$1/.env" > "$tmp"
  printf '%s=%s\n' "$2" "$3" >> "$tmp"
  cat "$tmp" > "$1/.env"
  rm -f "$tmp"
}
# The shell environment is cleared so a developer's own exports cannot fill in a
# value the fixture left out.
run() { # run <dir>; sets rc, $1/out and $1/docker.log
  : > "$1/docker.log"
  (cd "$1" && env -i PATH="$TMP/bin:$PATH" HOME="$1" DOCKER_LOG="$1/docker.log" \
    STUB_UP_FAILS="${STUB_UP_FAILS:-}" bash init-prod.sh) > "$1/out" 2>&1
  rc=$?
}
value_of() { grep -E "^$2=" "$1/.env" | tail -n 1 | cut -d= -f2-; }
mode_of() { ls -l "$1" | cut -c1-10; }

echo "Case 1: Let's Encrypt, no certificate yet"
D="$TMP/le"; mkinstall "$D"; set_env "$D" TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE true
chmod 640 "$D/.env"
run "$D"
check "script exits 0" "$rc"
CERTBOT_LINE="$(grep '^run|' "$D/docker.log")"
[[ "$CERTBOT_LINE" == *'|certbot/certbot:v5.7.0|certonly|--standalone|'* ]]
check "docker run receives the pinned certbot image and certonly --standalone" $?
[[ "$CERTBOT_LINE" == *'|-d|trueppm.example.com' ]]; check "docker run receives the domain" $?
grep -q '^compose|.*|up|-d$' "$D/docker.log"; check "the stack is started" $?

echo "Case 2: an empty encryption key is generated, once"
KEY="$(value_of "$D" INTEGRATION_ENCRYPTION_KEY)"
python3 -c 'import base64,sys; k=sys.argv[1]; sys.exit(0 if len(k)==44 and len(base64.b64decode(k,altchars=b"-_",validate=True))==32 else 1)' "$KEY"
check "a valid Fernet key is written to .env" $?
if [[ -n "$KEY" ]] && ! grep -qF -- "$KEY" "$D/out"; then r=0; else r=1; fi
check "the key is never printed" "$r"
[[ "$(mode_of "$D/.env")" == "-rw-r-----" ]]; check ".env keeps its permissions" $?
run "$D"
[[ "$rc" -eq 0 && "$(value_of "$D" INTEGRATION_ENCRYPTION_KEY)" == "$KEY" ]]
check "a second run leaves the key unchanged" $?

echo "Case 3: an existing key is never replaced, in any spelling Compose reads"
for line in 'INTEGRATION_ENCRYPTION_KEY=operator-key' \
  'INTEGRATION_ENCRYPTION_KEY="operator-key"' \
  'export INTEGRATION_ENCRYPTION_KEY=operator-key' \
  'INTEGRATION_ENCRYPTION_KEY: operator-key'; do
  D="$TMP/keep"; rm -rf "$D"; mkinstall "$D"; set_env "$D" TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE true
  grep -v '^INTEGRATION_ENCRYPTION_KEY=' "$D/.env" > "$D/e"; printf '%s\n' "$line" >> "$D/e"; cat "$D/e" > "$D/.env"
  run "$D"
  [[ "$rc" -eq 0 && "$(grep INTEGRATION_ENCRYPTION_KEY "$D/.env" | grep -v '^[[:space:]]*#')" == "$line" ]]
  check "kept as written: $line" $?
done

echo "Case 4: no storage choice stops before any container"
D="$TMP/nostore"; mkinstall "$D"
run "$D"
[[ "$rc" -ne 0 ]]; check "script exits non-zero" $?
[[ ! -s "$D/docker.log" ]]; check "docker is never called" $?
grep -q 'TRUEPPM_DEFAULT_FILE_STORAGE=' "$D/out" && grep -q 'TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=true' "$D/out"
check "both options are named" $?

echo "Case 5: what counts as a storage choice"
storage() { # storage <expected ok|no> <KEY=VALUE>...
  local want="$1" d="$TMP/st" kv got=ok; shift
  rm -rf "$d"; mkinstall "$d"
  for kv in "$@"; do set_env "$d" "${kv%%=*}" "${kv#*=}"; done
  run "$d"
  [[ "$rc" -eq 0 ]] || got=no
  [[ "$got" == "$want" ]]; check "$* -> $want" $?
}
storage ok TRUEPPM_DEFAULT_FILE_STORAGE=storages.backends.s3.S3Storage TRUEPPM_S3_BUCKET_NAME=b
storage no TRUEPPM_DEFAULT_FILE_STORAGE=storages.backends.s3.S3Storage
storage no TRUEPPM_DEFAULT_FILE_STORAGE=django.core.files.storage.FileSystemStorage
storage no TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=false
storage ok "TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=True   # single server"

echo "Case 6: a failed 'up' says where the reason is"
D="$TMP/upfail"; mkinstall "$D"; set_env "$D" TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE true
STUB_UP_FAILS=1 run "$D"
[[ "$rc" -ne 0 ]]; check "script exits non-zero" $?
grep -q 'docker compose -f docker-compose.prod.yml logs api-init' "$D/out"; check "names the api-init log command" $?
if grep -q 'Stack started' "$D/out"; then r=1; else r=0; fi; check "does not claim the stack started" "$r"

echo "Case 7: a real key next to an empty assignment is never lost"
# The shipped .env.example carries an empty INTEGRATION_ENCRYPTION_KEY= line, so a
# real key pasted elsewhere in the file makes two assignments. Compose uses the
# last one; the script must keep the real value either way.
dup() { # dup <name> <real-line> <empty-line> <real-first|real-last> <expect-note yes|no>
  D="$TMP/dup"; rm -rf "$D"; mkinstall "$D"; set_env "$D" TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE true
  grep -v -E '^[[:space:]]*(export[[:space:]]+)?INTEGRATION_ENCRYPTION_KEY[[:space:]]*[=:]' "$D/.env" > "$D/e"
  if [[ "$4" == real-first ]]; then printf '%s\n%s\n' "$2" "$3" > "$D/pair"; else printf '%s\n%s\n' "$3" "$2" > "$D/pair"; fi
  cat "$D/pair" "$D/e" > "$D/.env"
  run "$D"
  local live
  live="$(grep -E '^[[:space:]]*(export[[:space:]]+)?INTEGRATION_ENCRYPTION_KEY[[:space:]]*[=:]' "$D/.env")"
  [[ "$rc" -eq 0 ]]; check "$1: exits 0" $?
  grep -qF -- 'operator-key' <<<"$live"; check "$1: the real key survives" $?
  # Compose reads the last assignment, so it must not be the empty one.
  [[ "$(tail -n 1 <<<"$live")" == *operator-key* ]]; check "$1: the last assignment holds the key" $?
  if grep -q 'Generated INTEGRATION_ENCRYPTION_KEY' "$D/out"; then r=1; else r=0; fi
  check "$1: nothing is generated over it" "$r"
  if grep -qF -- 'operator-key' "$D/out"; then r=1; else r=0; fi
  check "$1: the key is never printed" "$r"
  if [[ "$5" == yes ]]; then grep -q 'assigned more than once' "$D/out"; check "$1: the duplicate is named" $?; fi
}
dup "real above blank" 'INTEGRATION_ENCRYPTION_KEY=operator-key' 'INTEGRATION_ENCRYPTION_KEY=' real-first yes
dup "real below blank" 'INTEGRATION_ENCRYPTION_KEY=operator-key' 'INTEGRATION_ENCRYPTION_KEY=' real-last no
dup "quoted above blank" 'INTEGRATION_ENCRYPTION_KEY="operator-key"' 'INTEGRATION_ENCRYPTION_KEY=' real-first yes
dup "export above blank" 'export INTEGRATION_ENCRYPTION_KEY=operator-key' 'INTEGRATION_ENCRYPTION_KEY=' real-first yes
dup "colon above blank" 'INTEGRATION_ENCRYPTION_KEY: operator-key' 'INTEGRATION_ENCRYPTION_KEY=' real-first yes
dup "real above colon blank" 'INTEGRATION_ENCRYPTION_KEY=operator-key' 'INTEGRATION_ENCRYPTION_KEY:' real-first yes

echo "Case 8: a real SECRET_KEY above an empty one is kept"
D="$TMP/skdup"; mkinstall "$D"; set_env "$D" TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE true
grep -v '^SECRET_KEY=' "$D/.env" > "$D/e"
OPERATOR_SK="operator-secret-$(printf '%s' 0123456789 0123456789 abcdef | tr -d ' ')"
{ echo "SECRET_KEY=${OPERATOR_SK}"; cat "$D/e"; echo 'SECRET_KEY='; } > "$D/.env"
run "$D"
[[ "$rc" -eq 0 && "$(value_of "$D" SECRET_KEY)" == "$OPERATOR_SK" ]]
check "the real SECRET_KEY is the one left in .env" $?
if grep -q 'Generated SECRET_KEY' "$D/out"; then r=1; else r=0; fi; check "no SECRET_KEY is generated" "$r"

echo
echo "init-prod.test.sh: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
