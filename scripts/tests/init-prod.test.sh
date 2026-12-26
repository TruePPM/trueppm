#!/usr/bin/env bash
# scripts/tests/init-prod.test.sh — run init-prod.sh in a throwaway directory with
# a stub `docker` first on PATH. It never starts a container: where a real
# `docker compose` exists, some cases also call its `config`, which only renders
# the file, to see what the containers would get.
#
# The default TLS path (letsencrypt) needs a real domain to run for real, so no
# deploy drill covers it, and a comment inside its backslash-continued
# `docker run` shipped: bash -n and shellcheck both accept that construct. Only
# looking at the arguments docker actually receives catches it.
#
# Run: bash scripts/tests/init-prod.test.sh   (init-prod.sh runs under the same bash)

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
absent() { ! grep -qF -- "$1" "$2"; } # absent <text> <file>

# Resolved before the stub goes on any PATH.
REAL_DOCKER="$(command -v docker || true)"
if [[ -z "$REAL_DOCKER" ]] || ! "$REAL_DOCKER" compose version >/dev/null 2>&1; then REAL_DOCKER=""; fi
if [[ -n "$REAL_DOCKER" ]]; then
  echo "(container values are checked with: docker compose config)"
else
  echo "(no docker compose here: the checks of what the containers get are SKIPPED)"
fi

# GNU grep treats bytes that are invalid in the locale as binary, so run the
# script in a UTF-8 one, as an operator's shell does.
UTF8="$(locale -a 2>/dev/null | grep -iE '^(C|en_US)\.utf-?8$' | sed -n 1p)"

mkdir -p "$TMP/bin" "$TMP/badgrep"
cat > "$TMP/bin/docker" <<'STUB'
#!/usr/bin/env bash
# One line per invocation, arguments separated by '|'.
(IFS='|'; printf '%s\n' "$*") >> "$DOCKER_LOG"
if [[ "${STUB_UP_FAILS:-}" == 1 && "$1" == compose ]]; then exit 17; fi
exit 0
STUB
printf '#!/bin/sh\nexit 2\n' > "$TMP/badgrep/grep"
chmod +x "$TMP/bin/docker" "$TMP/badgrep/grep"

# A directory holding the script, its templates and the shipped .env.example,
# filled the way the README says to.
mkinstall() { # mkinstall <dir>
  rm -rf "$1"; mkdir -p "$1/nginx"
  cp "$REPO_ROOT/init-prod.sh" "$1/"
  cp "$REPO_ROOT/nginx/app.conf.template" "$REPO_ROOT/nginx/app-http.conf.template" "$1/nginx/"
  cp "$REPO_ROOT/.env.example" "$1/.env"
  set_env "$1" DB_PASSWORD stub-db-password-0123456789
  set_env "$1" REDIS_PASSWORD stub-redis-password-0123456789
}
set_env() { # set_env <dir> <key> <value>
  local tmp="$1/.env.tmp"
  LC_ALL=C grep -v -E "^[[:space:]]*#?[[:space:]]*$2=" "$1/.env" > "$tmp"
  printf '%s=%s\n' "$2" "$3" >> "$tmp"
  cat "$tmp" > "$1/.env"
  rm -f "$tmp"
}
# The shell environment is cleared so a developer's own exports cannot fill in a
# value the fixture left out.
run() { # run <dir> [VAR=value]...; sets rc, $1/out and $1/docker.log
  local d="$1"; shift
  : > "$d/docker.log"
  (cd "$d" && env -i PATH="$TMP/bin:$PATH" HOME="$d" LC_ALL="$UTF8" DOCKER_LOG="$d/docker.log" \
    ${1+"$@"} "$BASH" init-prod.sh) > "$d/out" 2>&1
  rc=$?
}
value_of() { grep -E "^$2=" "$1/.env" | tail -n 1 | cut -d= -f2-; }
mode_of() { ls -l "$1" | cut -c1-10; }
is_fernet() {
  python3 -c 'import base64,sys; k=sys.argv[1]; sys.exit(0 if len(k)==44 and len(base64.b64decode(k,altchars=b"-_",validate=True))==32 else 1)' "$1"
}
compose_config() { # compose_config <dir> <config option>...
  local d="$1"; shift
  cp "$REPO_ROOT/docker-compose.prod.yml" "$d/"
  (cd "$d" && env -i PATH="$PATH" HOME="$HOME" "$REAL_DOCKER" compose --env-file .env \
    -f docker-compose.prod.yml config "$@" 2>/dev/null)
}
# What the api container gets for KEY: ABSENT when it gets no such variable, ERROR
# when Compose refuses the file.
container_value() { # container_value <dir> <key>
  # `config` prints a literal `$` as `$$`, so that its output is itself a valid file.
  compose_config "$1" --format json | python3 -c '
import json, sys
try: env = json.load(sys.stdin)["services"]["api"]["environment"]
except ValueError: sys.exit(print("ERROR"))
print((env.get(sys.argv[1]) or "").replace("$$", "$") if sys.argv[1] in env else "ABSENT")' "$2"
}
check_container() { # check_container <name> <dir> <key> <expected>
  if [[ -z "$REAL_DOCKER" ]]; then return 0; fi
  [[ "$(container_value "$2" "$3")" == "$4" ]]; check "$1: the container gets the expected value" $?
}

echo "Case 1: Let's Encrypt, no certificate yet"
D="$TMP/le"; mkinstall "$D"; set_env "$D" TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE true
chmod 640 "$D/.env"; cp "$D/.env" "$D/before"
run "$D"
check "script exits 0" "$rc"
CERTBOT_LINE="$(grep '^run|' "$D/docker.log")"
[[ "$CERTBOT_LINE" == *'|certbot/certbot:v5.7.0|certonly|--standalone|'* ]]
check "docker run receives the pinned certbot image and certonly --standalone" $?
[[ "$CERTBOT_LINE" == *'|-d|trueppm.example.com' ]]; check "docker run receives the domain" $?
grep -q '^compose|.*|up|-d$' "$D/docker.log"; check "the stack is started" $?

echo "Case 2: a filled .env.example gets both keys, once, and only by appending"
SECRET="$(value_of "$D" SECRET_KEY)"; KEY="$(value_of "$D" INTEGRATION_ENCRYPTION_KEY)"
is_fernet "$KEY"; check "a valid Fernet key is written to .env" $?
[[ "${#SECRET}" -ge 50 ]]; check "a long SECRET_KEY is written to .env" $?
absent "${KEY:-MISSING}" "$D/out" && absent "${SECRET:-MISSING}" "$D/out"; check "neither is printed" $?
{ cat "$D/before"; printf 'SECRET_KEY=%s\nINTEGRATION_ENCRYPTION_KEY=%s\nCOMPOSE_PROFILES=letsencrypt\n' "$SECRET" "$KEY"; } | cmp -s - "$D/.env"
check "three lines are added and nothing else changes" $?
[[ "$(mode_of "$D/.env")" == "-rw-r-----" ]]; check ".env keeps its permissions" $?
check_container "SECRET_KEY" "$D" SECRET_KEY "$SECRET"
check_container "INTEGRATION_ENCRYPTION_KEY" "$D" INTEGRATION_ENCRYPTION_KEY "$KEY"
cp "$D/.env" "$D/first"; run "$D"
[[ "$rc" -eq 0 ]] && cmp -s "$D/.env" "$D/first"; check "a second run changes nothing" $?

# An install whose .env the script has no reason to touch except for KEY: plain
# HTTP leaves COMPOSE_PROFILES alone, storage is chosen and the other secret is
# set. So the whole file can be compared, not only the line under test.
secretenv() { # secretenv <dir> <key>
  mkinstall "$1"
  set_env "$1" TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE true
  set_env "$1" TLS_MODE none
  if [[ "$2" == SECRET_KEY ]]; then set_env "$1" INTEGRATION_ENCRYPTION_KEY other-operator-key
  else set_env "$1" SECRET_KEY other-operator-key-0123456789-0123456789; fi
}
LONG=abcdefghijklmnopqrstuvwxyz-0123456789
BOTH="SECRET_KEY INTEGRATION_ENCRYPTION_KEY"

# Run on a file that mentions KEY and expect no change at all. <text> goes at the
# end of the file; `%` in it stands for KEY. <lines> are the text's own line
# numbers, which the message must name.
untouched() { # untouched <name> <key> <text> <lines, "a b"> <container value>
  local name="$2, $1" key="$2" text="${3//%/$2}" base n want=""
  D="$TMP/same"; secretenv "$D" "$key"
  base="$(wc -l < "$D/.env")"
  printf '%s\n' "$text" >> "$D/.env"
  cp "$D/.env" "$D/before"
  run "$D"
  cmp -s "$D/.env" "$D/before"; check "$name: .env is byte for byte the same" $?
  for n in $4; do want="${want:+$want, }$((base + n))"; done
  grep -qF "NOTE: .env already mentions $key (line $want)," "$D/out"; check "$name: names the key and the lines" $?
  absent abcdefgh "$D/out"; check "$name: no value is printed" $?
  absent "Generated $key" "$D/out"; check "$name: nothing is generated" $?
  check_container "$name" "$D" "$key" "$5"
}
starts() { [[ "$rc" -eq 0 ]] && grep -q '^compose|.*|up|-d$' "$D/docker.log"; check "$1: the script goes on to start the stack" $?; }

echo "Case 3: an existing key is left alone, in any spelling Compose reads"
for key in $BOTH; do
  for line in "%=$LONG" "%=\"$LONG\"" "export %=$LONG" "%: $LONG"; do
    untouched "[$line]" "$key" "$line" 1 "$LONG"; starts "$key, [$line]"
  done
  # Characters that a rewrite would change or cut short.
  untouched "quoted \$ and #" "$key" "%='\$a #$LONG'" 1 "\$a #$LONG"; starts "$key, quoted \$ and #"
  untouched "leading #" "$key" "%=#$LONG" 1 "#$LONG"; starts "$key, leading #"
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
  mkinstall "$d"
  for kv in "$@"; do set_env "$d" "${kv%%=*}" "${kv#*=}"; done
  run "$d"
  [[ "$rc" -eq 0 ]] || got=no
  [[ "$got" == "$want" ]]; check "$* -> $want" $?
}
S3=TRUEPPM_DEFAULT_FILE_STORAGE=storages.backends.s3.S3Storage
storage ok "$S3" TRUEPPM_S3_BUCKET_NAME=b
storage ok "$S3" 'TRUEPPM_S3_BUCKET_NAME="b" # ours'
storage no "$S3"
storage no TRUEPPM_DEFAULT_FILE_STORAGE=django.core.files.storage.FileSystemStorage
storage no TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=false
storage ok "TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=True   # single server"
storage no 'TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=false # true'
# A comment after `KEY=` is the value Compose passes on, not a choice.
storage no 'TRUEPPM_DEFAULT_FILE_STORAGE=  # none yet'
storage no "$S3" 'TRUEPPM_S3_BUCKET_NAME=  # none yet'

echo "Case 6: a failed 'up' says where the reason is"
D="$TMP/upfail"; mkinstall "$D"; set_env "$D" TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE true
run "$D" STUB_UP_FAILS=1
[[ "$rc" -ne 0 ]]; check "script exits non-zero" $?
grep -q 'docker compose -f docker-compose.prod.yml logs api-init' "$D/out"; check "names the api-init log command" $?
absent 'Stack started' "$D/out"; check "does not claim the stack started" $?

echo "Case 7: a name that appears anywhere is never generated over"
for key in $BOTH; do
  untouched "only in a comment" "$key" "# paste % here" 1 ABSENT; starts "$key, only in a comment"
  untouched "real, then an empty duplicate" "$key" "%=$LONG"$'\n%=' "1 2" ""
  untouched "real, then an empty export" "$key" "%=$LONG"$'\nexport %=' "1 2" ""
  untouched "empty, then real" "$key" $'%=\n'"%=$LONG" "1 2" "$LONG"; starts "$key, empty, then real"
  untouched "in a multi-line value" "$key" "OTHER_PEM='-----
%=
-----'" 2 ABSENT
  untouched "real, and in a multi-line value" "$key" "%=$LONG
OTHER_PEM='-----
%=
-----'" "1 3" "$LONG"; starts "$key, real, and in a multi-line value"
  untouched "after another value on its line" "$key" "OTHER='x' %=$LONG" 1 "$LONG"; starts "$key, after another value"
done

echo "Case 8: a real key under a quote that was never closed"
OPEN=never-closed-0123456789
for key in $BOTH; do
  # Compose refuses this file, so the operator has to repair it. A key generated
  # meanwhile would come last and win over the real one once they do.
  untouched "unclosed quote above" "$key" "DB_PASSWORD=\"$OPEN
%=$LONG" 2 ERROR
  sed "s/^DB_PASSWORD=\"$OPEN\$/&\"/" "$D/.env" > "$D/fixed"; cat "$D/fixed" > "$D/.env"
  check_container "$key, once the quote is closed" "$D" "$key" "$LONG"
  # An apostrophe in a later comment can close it by accident. Compose then accepts
  # the file and the key is swallowed, so nothing but its name gives it away.
  untouched "unclosed quote closed by accident" "$key" "DB_PASSWORD='$OPEN
%=$LONG
# it's" 2 ABSENT; starts "$key, unclosed quote closed by accident"
done

echo "Case 9: a file that is not text is refused before anything is written"
for enc in UTF-16LE UTF-16BE; do
  D="$TMP/utf16"; secretenv "$D" SECRET_KEY; echo "SECRET_KEY=$LONG" >> "$D/.env"
  python3 -c 'import sys; sys.stdout.buffer.write(open(sys.argv[1], "rb").read().decode().encode(sys.argv[2]))' \
    "$D/.env" "$enc" > "$D/before"; cat "$D/before" > "$D/.env"
  run "$D"
  [[ "$rc" -eq 1 ]] && grep -q 'not a plain text file' "$D/out"; check "$enc: exits 1 and says why" $?
  cmp -s "$D/.env" "$D/before"; check "$enc: .env is byte for byte the same" $?
  [[ ! -s "$D/docker.log" ]]; check "$enc: docker is never called" $?
done

echo "Case 10: Latin-1, CRLF and BOM files keep every byte"
encoded() { # encoded <latin1|crlf|bom|nonewline>; rewrites $D/.env
  case "$1" in
    latin1) { printf '# caf\xe9 r\xe9seau\n'; cat "$D/.env"; } > "$D/e" ;;
    crlf) sed $'s/$/\r/' "$D/.env" > "$D/e" ;;
    bom) { printf '\xef\xbb\xbf'; grep '^DB_PASSWORD=' "$D/.env"; grep -v '^DB_PASSWORD=' "$D/.env"; } > "$D/e" ;;
    nonewline) { cat "$D/.env"; printf 'LAST=x'; } > "$D/e" ;;
  esac
  cat "$D/e" > "$D/.env"; cp "$D/.env" "$D/before"
}
for key in $BOTH; do
  for enc in latin1 crlf bom nonewline; do
    D="$TMP/enc"; secretenv "$D" "$key"; echo "$key=$LONG" >> "$D/.env"; encoded "$enc"
    run "$D"
    [[ "$rc" -eq 0 ]] && cmp -s "$D/.env" "$D/before"; check "$key, $enc: an existing key's file is unchanged" $?
    check_container "$key, $enc, existing" "$D" "$key" "$LONG"

    secretenv "$D" "$key"; encoded "$enc"
    run "$D"; GOT="$(value_of "$D" "$key")"
    [[ "$rc" -eq 0 && "${#GOT}" -ge 44 ]] && grep -q "Generated $key" "$D/out"; check "$key, $enc: a missing key is generated" $?
    { cat "$D/before"; if [[ "$enc" == nonewline ]]; then echo; fi; echo "$key=$GOT"; } | cmp -s - "$D/.env"
    check "$key, $enc: and only appended" $?
    check_container "$key, $enc, generated" "$D" "$key" "$GOT"
  done
done
# The renewal line is a write too, and it is the one the default path makes.
D="$TMP/latin1le"; secretenv "$D" SECRET_KEY; echo "SECRET_KEY=$LONG" >> "$D/.env"; set_env "$D" TLS_MODE letsencrypt; encoded latin1
run "$D"
{ cat "$D/before"; echo COMPOSE_PROFILES=letsencrypt; } | cmp -s - "$D/.env"; check "latin1: the renewal profile is only appended" $?

echo "Case 11: lines Compose accepts do not stop the script"
for line in 'export FOO' 'FOO' 'FOO =1' '  FOO = 1' 'UID=1000' 'FOO: 1' 'FOO=${BAR:-x}' "FOO='a' BAR=b"; do
  D="$TMP/ok"; secretenv "$D" SECRET_KEY; { echo "SECRET_KEY=$LONG"; echo "$line"; } >> "$D/.env"
  cp "$D/.env" "$D/before"; run "$D"
  [[ "$rc" -eq 0 ]] && cmp -s "$D/.env" "$D/before"; check "[$line] is accepted" $?
  check_container "[$line]" "$D" SECRET_KEY "$LONG"
done
D="$TMP/ok"; secretenv "$D" SECRET_KEY; echo "SECRET_KEY=$LONG" >> "$D/.env"
sed 's/^DB_PASSWORD=/export &/' "$D/.env" > "$D/e"; cat "$D/e" > "$D/.env"; run "$D"
check "[export DB_PASSWORD=...] is accepted" "$rc"

echo "Case 12: an empty or placeholder SECRET_KEY is reported, not filled in"
for line in 'SECRET_KEY=' 'SECRET_KEY=""' 'SECRET_KEY=change-me' 'SECRET_KEY=tooshort'; do
  D="$TMP/bad"; secretenv "$D" SECRET_KEY; echo "$line" >> "$D/.env"; cp "$D/.env" "$D/before"; run "$D"
  [[ "$rc" -eq 1 && ! -s "$D/docker.log" ]] && grep -q '^ERROR: SECRET_KEY is' "$D/out"; check "[$line]: stops before docker" $?
  cmp -s "$D/.env" "$D/before"; check "[$line]: .env is unchanged" $?
done
D="$TMP/shell"; secretenv "$D" SECRET_KEY; run "$D" "SECRET_KEY=$LONG"
[[ "$rc" -eq 0 && -n "$(value_of "$D" SECRET_KEY)" ]]; check "a key that is only exported in the shell does not count" $?

echo "Case 13: a failed search is not an absent key"
D="$TMP/badgrep-run"; secretenv "$D" SECRET_KEY; echo "SECRET_KEY=$LONG" >> "$D/.env"; cp "$D/.env" "$D/before"
run "$D" PATH="$TMP/badgrep:$TMP/bin:$PATH"
[[ "$rc" -ne 0 && ! -s "$D/docker.log" ]] && cmp -s "$D/.env" "$D/before"; check "stops without a change" $?

echo "Case 14: the renewal profile is switched by appending"
# Captured first: `grep -q` on a pipe can kill the writer, which pipefail reports.
certbot_state() {
  local services; services="$(compose_config "$D" --services)"
  case $'\n'"$services"$'\n' in *$'\n'certbot$'\n'*) echo on ;; *$'\n'api$'\n'*) echo off ;; *) echo ERROR ;; esac
}
D="$TMP/prof"; secretenv "$D" SECRET_KEY; echo "SECRET_KEY=$LONG" >> "$D/.env"; set_env "$D" TLS_MODE letsencrypt
run "$D"; cp "$D/.env" "$D/on"
[[ "$(tail -n 1 "$D/.env")" == COMPOSE_PROFILES=letsencrypt ]]; check "Let's Encrypt turns it on" $?
if [[ -n "$REAL_DOCKER" ]]; then [[ "$(certbot_state)" == on ]]; check "and Compose then runs certbot" $?; fi
sed 's/^TLS_MODE=.*/TLS_MODE=none/' "$D/on" > "$D/before"; cat "$D/before" > "$D/.env"; run "$D"
{ cat "$D/before"; echo COMPOSE_PROFILES=; } | cmp -s - "$D/.env"; check "switching away appends an empty value" $?
if [[ -n "$REAL_DOCKER" ]]; then [[ "$(certbot_state)" == off ]]; check "and Compose then does not run certbot" $?; fi
cp "$D/.env" "$D/before"; run "$D"; cmp -s "$D/.env" "$D/before"; check "a second run changes nothing" $?
echo COMPOSE_PROFILES=mine >> "$D/.env"; cp "$D/.env" "$D/before"; run "$D"
cmp -s "$D/.env" "$D/before"; check "an operator's own value is left alone" $?

echo
echo "init-prod.test.sh: $pass passed, $fail failed"
[[ "$fail" -eq 0 ]]
