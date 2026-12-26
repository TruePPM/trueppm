#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# init-prod.sh — one-time production setup: configure TLS mode, obtain
# certificates if needed, and start the production stack.
#
# TLS_MODE (set in .env):
#   letsencrypt  — obtain a Let's Encrypt certificate via ACME (default)
#   selfsigned   — generate a self-signed certificate for staging / internal use
#   none         — serve over plain HTTP (no TLS)
#
# Usage:
#   cp .env.example .env   # fill in DOMAIN, TLS_MODE, passwords, etc.
#   chmod +x init-prod.sh
#   ./init-prod.sh
# ---------------------------------------------------------------------------
set -euo pipefail

# Load .env so DOMAIN, TLS_MODE, etc. are available.
if [[ ! -f .env ]]; then
  echo "ERROR: .env file not found. Copy .env.example and fill in the required values." >&2
  exit 1
fi
# A NUL byte means the file was saved as UTF-16 or is not text at all. Compose
# cannot read it, and every text tool below would misread or shorten it.
if [[ "$(LC_ALL=C tr -d '\000' < .env | wc -c)" -ne "$(wc -c < .env)" ]]; then
  echo "ERROR: .env is not a plain text file (it contains NUL bytes, as a UTF-16 file does)." >&2
  echo "  Save it as UTF-8 and run this again. Nothing was changed." >&2
  exit 1
fi
# Parse .env as KEY=VALUE, never `source` it (#3189).
#
# `set -a; source .env` executes the file as bash. .env.example documents
#   CSP_CONNECT_SRC='self' wss:
# which bash reads as an assignment prefix plus the COMMAND `wss:` — so under
# `set -euo pipefail` this script died with exit 127 on a line the file itself
# tells you to uncomment, while Docker Compose parses it correctly. The value
# worked everywhere except the script the documentation tells you to run.
#
# Worse: a password containing `$(...)` or a backtick would have been EXECUTED.
# .env holds DB_PASSWORD and REDIS_PASSWORD, and both are meant to be random —
# `python3 -c "import secrets; ..."` output routinely contains `$`.
#
# This reader assigns, exports, and evaluates nothing. It mirrors Compose's own
# rules: skip blanks and comments, split on the first `=`, and strip ONE layer
# of quotes only when they surround the WHOLE value — so `CSP_CONNECT_SRC='self'
# wss:` keeps the quotes CSP syntax actually requires.
load_env_file() {
  local LC_ALL=C                               # bytes, so a Latin-1 file reads the same
  local file="$1" line key value
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line#$'\xef\xbb\xbf'}"             # tolerate a UTF-8 byte order mark
    line="${line%$'\r'}"                       # tolerate CRLF-saved .env files
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    key="${key#"${key%%[![:space:]]*}"}"       # ltrim
    key="${key%"${key##*[![:space:]]}"}"       # rtrim
    if [[ "$key" =~ ^export[[:space:]]+(.*)$ ]]; then key="${BASH_REMATCH[1]}"; fi
    # Anything that is not a shell-legal name is not a variable assignment.
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
    # Valid in .env, but read-only in bash, where assigning one ends the script.
    case "$key" in BASHOPTS|BASH_VERSINFO|EUID|PPID|SHELLOPTS|UID) continue ;; esac
    value="${line#*=}"
    if [[ ${#value} -ge 2 && "$value" == \"*\" ]]; then
      value="${value:1:${#value}-2}"
    elif [[ ${#value} -ge 2 && "$value" == \'*\' ]]; then
      value="${value:1:${#value}-2}"
    fi
    printf -v "$key" '%s' "$value"
    export "${key?}"
  done < "$file"
}

# Judge the secrets by the file alone. A value that is only exported in your shell
# never reaches a container through env_file.
unset SECRET_KEY INTEGRATION_ENCRYPTION_KEY
load_env_file .env

: "${DOMAIN:?Set DOMAIN=yourdomain.com in .env}"
: "${DB_PASSWORD:?Set DB_PASSWORD in .env}"
: "${REDIS_PASSWORD:?Set REDIS_PASSWORD in .env}"

# ---------------------------------------------------------------------------
# .env helpers
# ---------------------------------------------------------------------------
# .env is the operator's file and may hold the only copy of a secret, so this
# script never edits, moves or removes a line in it. The one write is an append.
append_env_line() {
  local lead=""
  # Without this, an append would run on from a last line that has no newline.
  if [[ -n "$(LC_ALL=C tail -c 1 .env)" ]]; then lead=$'\n'; fi
  printf '%s%s\n' "${lead}" "$1" >> .env
}

# The line numbers in .env that mention KEY as a whole word, anywhere: a comment
# and the inside of another value count too. Deliberately not a parser. "Not
# mentioned" is the only answer that proves no value can be there to override.
env_lines_naming() {
  local found rc=0
  found="$(LC_ALL=C grep -nE "(^|[^A-Za-z0-9_])$1([^A-Za-z0-9_]|\$)" .env)" || rc=$?
  # 1 is "no match". Anything higher is a failed read, not an absent key.
  if (( rc > 1 )); then
    echo "ERROR: could not read .env. Nothing was changed." >&2
    return 1
  fi
  printf '%s' "${found}" | LC_ALL=C cut -d: -f1 | tr '\n' ' ' | sed 's/ *$//'
}

# A best-effort reading of the last plain assignment of KEY, for settings that are
# not secret. Only checks and the renewal profile use it.
env_file_value() {
  local LC_ALL=C bom=$'\xef\xbb\xbf' v
  v="$(LC_ALL=C sed -nE "s/^(${bom})?[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*[=:](.*)\$/\\3/p" .env | tail -n 1)"
  v="${v%$'\r'}"
  v="${v#"${v%%[![:space:]]*}"}"
  case "${v}" in
    \"*) v="${v#?}"; v="${v%%\"*}" ;;
    \'*) v="${v#?}"; v="${v%%\'*}" ;;
    *) v="${v%% \#*}"; v="${v%"${v##*[![:space:]]}"}" ;;
  esac
  printf '%s' "${v}"
}

# ---------------------------------------------------------------------------
# Reject documented placeholders, in every secret (#3176, #3187)
# ---------------------------------------------------------------------------
# The :? checks only assert non-empty, which a shipped placeholder satisfies — so
# catch the copy-paste here rather than letting the stack come up on a credential
# published in this repository. SECRET_KEY is the case that mattered most: the
# placeholder .env.example used to ship was 56 characters and did not start with
# "django-insecure-", so it cleared validate_secret_key AND validate_signing_key,
# and JWT_SIGNING_KEY defaults to SECRET_KEY — a verbatim `cp .env.example .env`
# produced a production install whose token-signing key was public.
#
# The API enforces the same rules at import time; failing here gives the operator
# the error at the point they can still fix it, rather than in a crash-looping
# container.
reject_placeholder() {
  local name="$1" value="$2" gen="$3" minlen="$4"
  local lower
  lower="$(printf '%s' "${value}" | LC_ALL=C tr '[:upper:]' '[:lower:]')"
  case "${lower}" in
    replace-with*|change-me*|changeme|password|postgres|trueppm|secret|django-insecure-*)
      echo "ERROR: ${name} is still a placeholder ('${value}'). Generate a real one:" >&2
      echo "  ${gen}" >&2
      exit 1
      ;;
  esac
  if (( ${#value} < minlen )); then
    echo "ERROR: ${name} is ${#value} characters; minimum is ${minlen}." >&2
    echo "  ${gen}" >&2
    exit 1
  fi
}

_TOKEN_GEN='python3 -c "import secrets; print(secrets.token_urlsafe(50))"'

# Append a generated KEY to .env, but only when nothing in the file mentions KEY.
# Otherwise change nothing and say where to look: deciding whether an existing line
# holds a value would mean parsing .env exactly as Compose does, and a mistake
# there replaces a real secret. Sets named_on to the line numbers, empty when a
# value was generated.
ensure_secret() {
  local key="$1" hint="$2" generator="$3" value
  named_on="$(env_lines_naming "${key}")" || exit 1
  if [[ -n "${named_on}" ]]; then
    echo "NOTE: .env already mentions ${key} (line ${named_on// /, }), so it was left as it is."
    echo "  Make sure it has a non-empty value there, and delete any duplicate or empty line"
    echo "  yourself. This script generates a value only when nothing in .env mentions the name."
    return 0
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    echo "ERROR: .env has no ${key} and python3 is not available to generate one." >&2
    echo "  Set ${key} in .env to ${hint}." >&2
    exit 1
  fi
  value="$(python3 -c "${generator}")"
  append_env_line "${key}=${value}"
  echo "Generated ${key} and added it to the end of .env."
}

# SECRET_KEY has no external coupling: a new one invalidates sessions and issued
# JWTs but nothing persisted, so generating it on first run is safe. DB_PASSWORD
# and REDIS_PASSWORD are NOT generated for exactly that reason inverted: by the
# time this script runs a second time the datastore volumes may already hold the
# old credential, and a new one would lock the stack out of its own database.
ensure_secret SECRET_KEY 'a long random string (at least 32 characters)' \
  'import secrets; print(secrets.token_urlsafe(50))'
# Report an empty, short or placeholder key now rather than in the api-init log,
# but only when it is certain: one line names it, and its value is plain. The API
# checks every other case itself when it starts.
if [[ -n "${named_on}" && "${named_on}" != *" "* && -n "${SECRET_KEY+set}" ]]; then
  case "${SECRET_KEY}" in
    *\$*|\"*|\'*) ;;
    *) reject_placeholder SECRET_KEY "${SECRET_KEY}" "${_TOKEN_GEN}" 32 ;;
  esac
fi
# JWT_SIGNING_KEY is optional and defaults to SECRET_KEY; only check an explicit one.
if [[ -n "${JWT_SIGNING_KEY:-}" ]]; then
  reject_placeholder JWT_SIGNING_KEY "${JWT_SIGNING_KEY}" "${_TOKEN_GEN}" 32
fi
for _cred in DB_PASSWORD REDIS_PASSWORD; do
  reject_placeholder "${_cred}" "${!_cred}" \
    'python3 -c "import secrets; print(secrets.token_urlsafe(32))"' 12
done
unset _cred

# INTEGRATION_ENCRYPTION_KEY encrypts stored integration credentials, so replacing
# one that is in use would make them unreadable. A Fernet key is 32 random bytes,
# URL-safe base64, which needs only the standard library. It is never printed.
ensure_secret INTEGRATION_ENCRYPTION_KEY '32 random bytes, URL-safe base64 encoded' \
  'import base64,os; print(base64.urlsafe_b64encode(os.urandom(32)).decode())'
if [[ -z "${named_on}" ]]; then
  echo "  Back up .env: stored integration credentials cannot be read without this key."
fi
# load_env_file exported its own reading of both. Drop it, so that Compose takes
# them from the file and never from this script's environment.
unset named_on SECRET_KEY INTEGRATION_ENCRYPTION_KEY

# Attachment storage is the operator's decision, so this stops rather than
# choosing. The API refuses to start without one; say so here, before any
# container runs, instead of only in the api-init log.
_is_true() {
  case "$(printf '%s' "$1" | LC_ALL=C tr '[:upper:]' '[:lower:]')" in
    true|on|ok|y|yes|1) return 0 ;;
    # A reference to another variable cannot be judged here. The API checks it.
    *\$*) return 0 ;;
  esac
  return 1
}
_storage_ok=false
_backend="$(env_file_value TRUEPPM_DEFAULT_FILE_STORAGE)"
# A leading `#` is a comment written after `KEY=`, which Compose passes on as the
# value. It names no backend and no bucket.
case "${_backend}" in
  ""|\#*|django.core.files.storage.FileSystemStorage|django.core.files.storage.filesystem.FileSystemStorage) ;;
  storages.backends.s3.S3Storage|storages.backends.s3boto3.S3Boto3Storage)
    [[ "$(env_file_value TRUEPPM_S3_BUCKET_NAME)" == [!#]* ]] && _storage_ok=true ;;
  *) _storage_ok=true ;;
esac
# A read-only demo never writes an attachment, and the API skips the check too.
if _is_true "$(env_file_value TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE)" \
  || _is_true "$(env_file_value TRUEPPM_DEMO_READ_ONLY)"; then
  _storage_ok=true
fi
if [[ "${_storage_ok}" != true ]]; then
  echo "ERROR: no attachment storage is configured, and the API will not start without one." >&2
  echo "  Set ONE of these in .env (see the 'Attachment storage' section of .env.example):" >&2
  echo "  (a) Object storage (recommended):" >&2
  echo "        TRUEPPM_DEFAULT_FILE_STORAGE=storages.backends.s3.S3Storage" >&2
  echo "        TRUEPPM_S3_BUCKET_NAME=<your bucket>" >&2
  echo "  (b) Local disk on this server (you must back it up):" >&2
  echo "        TRUEPPM_ALLOW_LOCAL_ATTACHMENT_STORAGE=true" >&2
  exit 1
fi
unset _storage_ok _backend

TLS_MODE="${TLS_MODE:-letsencrypt}"

# ---------------------------------------------------------------------------
# Validate TLS_MODE
# ---------------------------------------------------------------------------
case "${TLS_MODE}" in
  letsencrypt|selfsigned|none) ;;
  *)
    echo "ERROR: Invalid TLS_MODE='${TLS_MODE}'. Must be one of: letsencrypt, selfsigned, none." >&2
    exit 1
    ;;
esac

# ---------------------------------------------------------------------------
# Select nginx config template based on TLS_MODE
# ---------------------------------------------------------------------------
if [[ "${TLS_MODE}" == "none" ]]; then
  echo ""
  echo "  ============================================================"
  echo "  WARNING: TLS_MODE=none — TruePPM will serve over plain HTTP."
  echo "  Session cookies and API traffic will NOT be encrypted."
  echo "  Do NOT use for deployments reachable from the public internet."
  echo "  ============================================================"
  echo ""
  cp nginx/app-http.conf.template nginx/active.conf.template
else
  cp nginx/app.conf.template nginx/active.conf.template
fi

# ---------------------------------------------------------------------------
# Certificate handling
# ---------------------------------------------------------------------------
if [[ "${TLS_MODE}" == "letsencrypt" ]]; then
  : "${CERTBOT_EMAIL:?Set CERTBOT_EMAIL in .env when TLS_MODE=letsencrypt}"

  echo "Obtaining Let's Encrypt certificate for ${DOMAIN} ..."

  # First issuance runs standalone, in its own container with :80 published.
  # It cannot use the webroot: the nginx TLS config references certificate
  # files that do not exist yet, so nginx cannot start to serve the ACME
  # challenge until after this succeeds. RENEWALS do go through the webroot —
  # see the certbot service in docker-compose.prod.yml, which overrides the
  # authenticator recorded here with `-a webroot`, because by then nginx owns
  # :80 and a standalone renewal could never bind it.
  #
  # The image tag is pinned to match the certbot service in
  # docker-compose.prod.yml: this run writes the renewal lineage that container
  # reads back. No comment may sit between these backslash-continued lines — it
  # ends the command early, and docker then gets no image name.
  docker run --rm \
    -p 80:80 \
    -v "$(pwd)/certbot/conf:/etc/letsencrypt" \
    -v "$(pwd)/certbot/www:/var/www/certbot" \
    certbot/certbot:v5.7.0 certonly \
      --standalone \
      --email "${CERTBOT_EMAIL}" \
      --agree-tos --no-eff-email \
      -d "${DOMAIN}"

elif [[ "${TLS_MODE}" == "selfsigned" ]]; then
  echo "Generating self-signed certificate for ${DOMAIN} ..."

  mkdir -p certbot/conf/live/"${DOMAIN}"
  openssl req -x509 -nodes -days 365 -newkey rsa:2048 \
    -keyout certbot/conf/live/"${DOMAIN}"/privkey.pem \
    -out    certbot/conf/live/"${DOMAIN}"/fullchain.pem \
    -subj   "/CN=${DOMAIN}" \
    -addext "subjectAltName=DNS:${DOMAIN}"
fi

# ---------------------------------------------------------------------------
# Activate (or deactivate) the certbot renewal profile
# ---------------------------------------------------------------------------
# The certbot service in docker-compose.prod.yml sits behind
# `profiles: ["letsencrypt"]`, so it only exists while that profile is active.
# The choice is persisted into .env rather than passed as `--profile` on the
# `up` below, because docker compose reads COMPOSE_PROFILES from .env on EVERY
# invocation — including the plain `docker compose ... up -d` an operator runs
# later and the systemd unit in the deployment docs, neither of which passes a
# flag. A --profile here would have activated renewal for this one command and
# nothing else, which is how the certificate silently expired at ~90 days
# (#2804).
#
# Like the secrets, it is only ever appended: Compose uses the last assignment, so
# a new line overrides an older one without touching it.
if [[ "${TLS_MODE}" == "letsencrypt" ]]; then
  if [[ "$(env_file_value COMPOSE_PROFILES)" != letsencrypt ]]; then
    append_env_line COMPOSE_PROFILES=letsencrypt
    echo "Enabled COMPOSE_PROFILES=letsencrypt in .env (certbot renewal service)."
  fi
  # The value load_env_file exported may predate that line, and would win over it.
  unset COMPOSE_PROFILES
elif [[ "$(env_file_value COMPOSE_PROFILES)" == letsencrypt ]]; then
  # Switching away from Let's Encrypt: turn the profile off so a certbot with no
  # lineage to renew is not left running. An operator's own value is left alone.
  append_env_line COMPOSE_PROFILES=
  unset COMPOSE_PROFILES
  echo "Turned off COMPOSE_PROFILES in .env (no certificate to renew)."
fi

# ---------------------------------------------------------------------------
# Start the production stack
# ---------------------------------------------------------------------------
echo "Starting TruePPM production stack ..."
if ! docker compose -f docker-compose.prod.yml up -d; then
  echo "" >&2
  echo "ERROR: the stack did not start. The API's startup checks and migrations run in" >&2
  echo "  api-init; read its log for the reason:" >&2
  echo "    docker compose -f docker-compose.prod.yml logs api-init" >&2
  exit 1
fi

echo ""
echo "  Stack started. Retrieve the initial admin password with:"
echo "    docker compose -f docker-compose.prod.yml exec api cat /run/trueppm/admin_password"
echo ""
if [[ "${TLS_MODE}" == "letsencrypt" ]]; then
  echo "  Certificate renewal runs in the 'certbot' service (webroot, every 12h);"
  echo "  nginx reloads every 6h to pick up a renewed certificate. Verify with:"
  echo "    docker compose -f docker-compose.prod.yml ps certbot"
  echo ""
fi
