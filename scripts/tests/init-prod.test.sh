#!/usr/bin/env bash
# scripts/tests/init-prod.test.sh — run init-prod.sh in a throwaway directory with
# a stub `docker` first on PATH. It never talks to a real daemon: where a real
# `docker compose` exists, cases 7-10 call only its `config`, which renders the
# file and starts nothing.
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

# Resolved before the stub goes on any PATH. Compose is the authority on what a
# .env line means; a CI image without it falls back to the reader below.
REAL_DOCKER="$(command -v docker || true)"
if [[ -z "$REAL_DOCKER" ]] || ! "$REAL_DOCKER" compose version >/dev/null 2>&1; then REAL_DOCKER=""; fi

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

# What the api container gets for KEY. Prints ABSENT when it gets no such variable
# and ERROR when the file is refused.
#
# reader.py is a second implementation of Compose's dotenv rules, written apart
# from the one in init-prod.sh so the two cannot share a mistake silently. It is
# all a runner without Compose has, so where Compose exists each answer is checked
# against it as well.
cat > "$TMP/reader.py" <<'PY'
import re, sys
text = open(sys.argv[1], "rb").read().decode().removeprefix("\ufeff")
env, i, SP = {}, 0, "\t\v\f\r \x85\xa0"
def expand(v):
    return re.sub(r"\$(?:(\$)|(\w+)|\{(\w+)\})",
                  lambda m: "$" if m[1] else m[0] if (m[2] or m[3])[0].isdigit() else env.get(m[2] or m[3], ""), v)
while True:
    while i < len(text) and text[i].isspace(): i += 1
    if i >= len(text): break
    if text[i] == "#":
        i = text.find("\n", i)
        if i < 0: break
        continue
    m = re.compile(r"(?:export\s+)?([\w.\-\[\]\t ]*?)[\t\r ]*([=:\n]|\Z)").match(text, i)
    if not m: sys.exit(print("ERROR"))
    i = m.end()
    if m[2] not in ("=", ":"): continue
    while i < len(text) and text[i] in SP: i += 1
    if text[i:i + 1] in ("'", '"'):
        quote, out, i = text[i], "", i + 1
        while i < len(text) and text[i] != quote:
            if text[i] == "\\" and text[i + 1:i + 2] == quote: i += 1
            elif text[i] == "\\": out += "\\"; i += 1
            out += text[i]; i += 1
        if i >= len(text): sys.exit(print("ERROR"))
        i += 1
        env[m[1]] = expand(out) if quote == '"' else out
    else:
        end = text.find("\n", i); end = len(text) if end < 0 else end
        env[m[1]] = expand(text[i:end].split(" #")[0].rstrip()); i = end
print(env.get(sys.argv[2], "ABSENT"))
PY
container_value() { # container_value <dir> <key>
  if [[ -z "$REAL_DOCKER" ]]; then python3 "$TMP/reader.py" "$1/.env" "$2"; return; fi
  cp "$REPO_ROOT/docker-compose.prod.yml" "$1/"
  # `config` prints a literal `$` as `$$`, so that its output is itself a valid file.
  (cd "$1" && env -i PATH="$PATH" HOME="$HOME" "$REAL_DOCKER" compose --env-file .env \
    -f docker-compose.prod.yml config --format json 2>/dev/null) | python3 -c '
import json, sys
try: env = json.load(sys.stdin)["services"]["api"]["environment"]
except ValueError: sys.exit(print("ERROR"))
print((env.get(sys.argv[1]) or "").replace("$$", "$") if sys.argv[1] in env else "ABSENT")' "$2"
}
if [[ -n "$REAL_DOCKER" ]]; then
  echo "(container values are read with: docker compose config)"
else
  echo "(no docker compose here: container values are read with the test's own dotenv reader)"
fi

# An install whose .env the script has no reason to touch except for KEY: plain
# HTTP leaves COMPOSE_PROFILES alone and the other secret is already set. So the
# whole file can be compared, not only the line under test.
secretenv() { # secretenv <dir> <key>
  rm -rf "$1"; mkinstall "$1"
  set_env "$1" TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE true
  set_env "$1" TLS_MODE none
  set_env "$1" INTEGRATION_ENCRYPTION_KEY other-operator-key
  grep -v "^$2=" "$1/.env" > "$1/rest"
}

LONG=abcdefghijklmnopqrstuvwxyz-0123456789
# <what the file says after KEY's name>|<what the container must get>. `%` stands
# for the key name, so the prefix can carry `export` and the separator can be `:`.
REALS=(
  "%=$LONG==|$LONG=="
  "%=#$LONG|#$LONG"
  "%=it's-$LONG|it's-$LONG"
  "%=\$1-$LONG|\$1-$LONG"
  "%=\$UNSET_NAME-$LONG|-$LONG"
  "%=$LONG   # rotated in May|$LONG"
  "%='abc\$HOME-$LONG #0123 =x'|abc\$HOME-$LONG #0123 =x"
  "%='$LONG' # rotated in May|$LONG"
  "%='it\\'s \$x $LONG'|it's \$x $LONG"
  "%=\"abc\\\"def \$\$x #1 $LONG\"|abc\"def \$x #1 $LONG"
  "export %='\$a #$LONG'|\$a #$LONG"
  "%: '\$a #$LONG'|\$a #$LONG"
  "  % = $LONG|$LONG"
)
BLANKS=('export %=' '%:' '%=""' "export %=''  # paste here" '%=   ')

keep() { # keep <key> <real-template> <container value> <blank-template> <above|below>
  local key="$1" real="${2//%/$1}" want="$3" blank="${4//%/$1}" got
  local name="$key [$real] $5 [$blank]"
  D="$TMP/dup"; secretenv "$D" "$key"
  { cat "$D/rest"; echo "$real"; } > "$D/expected"
  if [[ "$5" == above ]]; then { cat "$D/expected"; echo "$blank"; } > "$D/.env"
  else
    # Nothing to repair: Compose already reads the last line.
    { cat "$D/rest"; echo "$blank"; echo "$real"; } > "$D/.env"; cp "$D/.env" "$D/expected"
  fi
  run "$D"
  [[ "$rc" -eq 0 ]]; check "$name: exits 0" $?
  cmp -s "$D/.env" "$D/expected"; check "$name: only the empty line is gone, byte for byte" $?
  got="$(container_value "$D" "$key")"
  [[ "$got" == "$want" ]]; check "$name: the container gets the operator's value" $?
  [[ "$(python3 "$TMP/reader.py" "$D/.env" "$key")" == "$want" ]]; check "$name: the test's reader agrees" $?
  if grep -qF -- 'abcdefgh' "$D/out"; then r=1; else r=0; fi; check "$name: the value is never printed" "$r"
  if grep -q "Generated $key" "$D/out"; then r=1; else r=0; fi; check "$name: nothing is generated" "$r"
  if [[ "$5" == above ]]; then
    grep -q "$key was assigned more than once" "$D/out"; check "$name: the repair is announced" $?
    run "$D"
    [[ "$rc" -eq 0 ]] && cmp -s "$D/.env" "$D/expected"; check "$name: a second run changes nothing" $?
  fi
}

echo "Case 7: a real value next to an empty assignment is never lost or rewritten"
# The shipped .env.example carries empty SECRET_KEY= and INTEGRATION_ENCRYPTION_KEY=
# lines, so a real one pasted elsewhere makes two assignments. Compose uses the last.
for key in SECRET_KEY INTEGRATION_ENCRYPTION_KEY; do
  for pair in "${REALS[@]}"; do
    keep "$key" "${pair%|*}" "${pair##*|}" '%=' above
    keep "$key" "${pair%|*}" "${pair##*|}" '%=' below
  done
  for blank in "${BLANKS[@]}"; do keep "$key" "%='\$a #$LONG'" "\$a #$LONG" "$blank" above; done
done

echo "Case 8: a line whose meaning is not certain changes nothing"
unsure() { # unsure <key> <line-template>...; every line goes in the file, in order
  local key="$1" line name; shift; name="$key [$*]"
  D="$TMP/unsure"; secretenv "$D" "$key"
  { cat "$D/rest"; for line in "$@"; do echo "${line//%/$key}"; done; } > "$D/.env"
  cp "$D/.env" "$D/before"
  run "$D"
  cmp -s "$D/.env" "$D/before"; check "$name: .env is untouched" $?
  grep -qE "cannot tell whether .env gives $key a value \(line [0-9, ]+\)" "$D/out"
  check "$name: names the key and the line" $?
  if grep -qF -- 'abcdefgh' "$D/out"; then r=1; else r=0; fi; check "$name: the value is never printed" "$r"
}
for key in SECRET_KEY INTEGRATION_ENCRYPTION_KEY; do
  unsure "$key" "%=$LONG" '%=$UNSET_NAME'
  unsure "$key" "%=$LONG" '%="${UNSET_NAME:-}"'
  unsure "$key" "%=$LONG" '%=  # paste the key here'
  unsure "$key" "%=$LONG" '%'
  unsure "$key" "%=$LONG" "%='' OTHER=1"
  unsure "$key" "%=$LONG" "OTHER='x' %="
  unsure "$key" '%=$UNSET_NAME' '%='
  unsure "$key" $'\xc2\xa0'"%=$LONG"
  unsure "$key" "%='$LONG" "second line'" '%='
done

echo "Case 9: a quote that spans lines, or is missing its other half"
for key in SECRET_KEY INTEGRATION_ENCRYPTION_KEY; do
  D="$TMP/multi"; secretenv "$D" "$key"
  # Compose reads the inner line as part of OTHER_PEM, not as an assignment.
  { cat "$D/rest"; echo "$key='\$a #$LONG'"; printf "OTHER_PEM='-----\n%s=\n-----'\n" "$key"; } > "$D/.env"
  cp "$D/.env" "$D/before"; run "$D"
  [[ "$rc" -eq 0 ]] && cmp -s "$D/.env" "$D/before"; check "$key: text inside another value is left alone" $?
  [[ "$(container_value "$D" "$key")" == "\$a #$LONG" ]]; check "$key: and the container gets the real value" $?

  D="$TMP/open"; secretenv "$D" "$key"
  # The second file closes the quote by accident, three lines on. Either way the
  # real key is swallowed, so generating one would override it once that is fixed.
  for tail in "" "CSP='self'"; do
    { cat "$D/rest"; echo "OTHER='never closed"; echo "$key=$LONG"; echo "$tail"; } > "$D/.env"
    cp "$D/.env" "$D/before"; run "$D"
    [[ "$rc" -ne 0 ]] && cmp -s "$D/.env" "$D/before"; check "$key [$tail]: a missing quote stops without a change" $?
    [[ ! -s "$D/docker.log" ]] && grep -qE 'cannot read .env: line [0-9]+ ' "$D/out"; check "$key [$tail]: and says where" $?
    [[ "$(container_value "$D" "$key")" == ERROR ]]; check "$key [$tail]: Compose refuses that file too" $?
  done

  D="$TMP/swallowed"; secretenv "$D" "$key"
  { cat "$D/rest"; echo "$key="; printf "OTHER='never closed\n%s=%s\nX='\n" "$key" "$LONG"; } > "$D/.env"
  cp "$D/.env" "$D/before"; run "$D"
  cmp -s "$D/.env" "$D/before" && grep -q "cannot tell whether .env gives $key" "$D/out"
  check "$key: nothing is generated over a key another value swallowed" $?
done

echo "Case 10: a file from another editor, and a missing key"
for key in SECRET_KEY INTEGRATION_ENCRYPTION_KEY; do
  D="$TMP/crlf"; secretenv "$D" "$key"
  { printf '\xef\xbb\xbf%s=%s\r\n' "$key" "$LONG"; sed 's/$/\r/' "$D/rest"; } > "$D/expected"
  { cat "$D/expected"; printf '%s=\r\n' "$key"; } > "$D/.env"
  run "$D"
  [[ "$rc" -eq 0 ]] && cmp -s "$D/.env" "$D/expected"; check "$key: BOM and CRLF line endings survive the repair" $?
  [[ "$(container_value "$D" "$key")" == "$LONG" ]]; check "$key: and the container gets the real value" $?

  for blank in none '%=' 'export %=' '%:'; do
    D="$TMP/gen"; secretenv "$D" "$key"
    { if [[ "$blank" != none ]]; then echo "${blank//%/$key}"; fi; cat "$D/rest"; printf 'LAST=no-newline'; } > "$D/.env"
    run "$D"
    got="$(container_value "$D" "$key")"
    [[ "$rc" -eq 0 && "${#got}" -ge 44 ]] && grep -q "Generated $key" "$D/out"
    check "$key [$blank]: one is generated and reaches the container" $?
    { cat "$D/rest"; printf 'LAST=no-newline\n%s=%s\n' "$key" "$got"; } > "$D/expected"
    cmp -s "$D/.env" "$D/expected"; check "$key [$blank]: every other line is unchanged" $?
    cp "$D/.env" "$D/first"; run "$D"; cmp -s "$D/.env" "$D/first"; check "$key [$blank]: a second run changes nothing" $?
  done
done

echo "Case 11: a comment after KEY= is not a storage choice"
storage no 'TRUEPPM_DEFAULT_FILE_STORAGE=  # none yet'
storage no TRUEPPM_DEFAULT_FILE_STORAGE=storages.backends.s3.S3Storage 'TRUEPPM_S3_BUCKET_NAME=  # none yet'

echo
echo "init-prod.test.sh: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
