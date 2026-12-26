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
#   cp .env.example .env   # fill in DOMAIN, TLS_MODE, SECRET_KEY, etc.
#   chmod +x init-prod.sh
#   ./init-prod.sh
# ---------------------------------------------------------------------------
set -euo pipefail

# Load .env so DOMAIN, TLS_MODE, etc. are available.
if [[ ! -f .env ]]; then
  echo "ERROR: .env file not found. Copy .env.example and fill in the required values." >&2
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
  local file="$1" line key value
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"                       # tolerate CRLF-saved .env files
    [[ "$line" =~ ^[[:space:]]*(#|$) ]] && continue
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    key="${key#"${key%%[![:space:]]*}"}"       # ltrim
    key="${key%"${key##*[![:space:]]}"}"       # rtrim
    # Anything that is not a shell-legal name is not a variable assignment.
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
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

load_env_file .env

: "${DOMAIN:?Set DOMAIN=yourdomain.com in .env}"
: "${DB_PASSWORD:?Set DB_PASSWORD in .env}"
: "${REDIS_PASSWORD:?Set REDIS_PASSWORD in .env}"

# ---------------------------------------------------------------------------
# .env helpers
# ---------------------------------------------------------------------------
# Rewrite through a temp file and `cat` it back rather than `mv`, so .env keeps
# the 0600 permissions the operator set on it instead of inheriting mktemp's.
upsert_env_var() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp)"
  grep -v -E "^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*[=:]" .env > "${tmp}" || true
  printf '%s=%s\n' "${key}" "${value}" >> "${tmp}"
  cat "${tmp}" > .env
  rm -f "${tmp}"
  # Export too: this script sourced .env before rewriting it, so without this
  # the stale value in our own environment would take precedence over the file
  # for the `docker compose up` below.
  export "${key}=${value}"
}

# Drop KEY from .env only when it currently holds exactly EXPECTED, so an
# operator who set the variable to something of their own is never clobbered.
remove_env_var_if() {
  local key="$1" expected="$2" tmp current
  current="$(grep -E "^[[:space:]]*${key}=" .env | tail -n 1 | cut -d= -f2- || true)"
  [[ "${current}" == "${expected}" ]] || return 0
  tmp="$(mktemp)"
  grep -v -E "^[[:space:]]*${key}=" .env > "${tmp}" || true
  cat "${tmp}" > .env
  rm -f "${tmp}"
  unset "${key}"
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
  lower="$(printf '%s' "${value}" | tr '[:upper:]' '[:lower:]')"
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

# Every assignment of KEY in .env, one parsed value per line, in file order: the
# `export KEY=` and `KEY: value` spellings load_env_file skips are included, and
# so are empty ones. The script's own environment is not consulted, because a
# variable that is only exported in your shell never reaches a container through
# env_file.
env_file_values() {
  local key="$1" line value re
  re="^[[:space:]]*(export[[:space:]]+)?${key}[[:space:]]*[=:](.*)$"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ "$line" =~ $re ]] || continue
    value="${BASH_REMATCH[2]}"
    value="${value#"${value%%[![:space:]]*}"}"
    case "$value" in
      \"*) value="${value#\"}"; value="${value%%\"*}" ;;
      \'*) value="${value#\'}"; value="${value%%\'*}" ;;
      \#*) value="" ;;
      *) value="${value%%[[:space:]]#*}"
         value="${value%"${value##*[![:space:]]}"}" ;;
    esac
    printf '%s\n' "$value"
  done < .env
}

# The value Compose will hand the containers for KEY: the last assignment.
env_file_value() {
  local last
  last="$(env_file_values "$1" | tail -n 1)"
  printf '%s' "$last"
}

# The last NON-EMPTY value of KEY, or nothing. A secret is generated only when
# this is empty: judging by the last line alone would treat a real value that
# sits above a blank `KEY=` (a filled .env.example with the shipped line still
# at the bottom) as unset, and the rewrite would delete it.
env_file_nonempty_value() {
  local v
  v="$(env_file_values "$1" | grep -v '^$' | tail -n 1 || true)"
  printf '%s' "$v"
}

# A real value exists but the last assignment is empty, so Compose would hand
# the container an empty one. Collapse to a single line holding the real value
# and say so; the value itself is never printed.
heal_duplicate_env_var() {
  local key="$1" real
  real="$(env_file_nonempty_value "${key}")"
  [[ -n "${real}" && -z "$(env_file_value "${key}")" ]] || return 0
  upsert_env_var "${key}" "${real}"
  echo "NOTE: ${key} was assigned more than once in .env, with an empty line last."
  echo "  Kept the value you set and removed the duplicates."
}

# SECRET_KEY is GENERATED when absent or empty, and only then. It is the one
# secret here with no external coupling: rotating it invalidates sessions and
# issued JWTs but nothing persisted, so minting one on first run is safe.
# DB_PASSWORD and REDIS_PASSWORD are NOT generated for exactly that reason
# inverted — by the time this script runs a second time the datastore volumes may
# already hold the old credential, and silently minting a new one would lock the
# stack out of its own database.
if [[ -z "${SECRET_KEY:-}" && -n "$(env_file_nonempty_value SECRET_KEY)" ]]; then
  SECRET_KEY="$(env_file_nonempty_value SECRET_KEY)"
  heal_duplicate_env_var SECRET_KEY
  export SECRET_KEY
fi
if [[ -z "${SECRET_KEY:-}" ]]; then
  if ! command -v python3 >/dev/null 2>&1; then
    echo "ERROR: SECRET_KEY is empty and python3 is not available to generate one." >&2
    echo "  Set SECRET_KEY in .env to a long random string (at least 32 characters)." >&2
    exit 1
  fi
  SECRET_KEY="$(python3 -c 'import secrets; print(secrets.token_urlsafe(50))')"
  upsert_env_var SECRET_KEY "${SECRET_KEY}"
  echo "Generated SECRET_KEY and wrote it to .env (it was empty)."
fi

reject_placeholder SECRET_KEY "${SECRET_KEY}" "${_TOKEN_GEN}" 32
# JWT_SIGNING_KEY is optional and defaults to SECRET_KEY; only check an explicit one.
if [[ -n "${JWT_SIGNING_KEY:-}" ]]; then
  reject_placeholder JWT_SIGNING_KEY "${JWT_SIGNING_KEY}" "${_TOKEN_GEN}" 32
fi
for _cred in DB_PASSWORD REDIS_PASSWORD; do
  reject_placeholder "${_cred}" "${!_cred}" \
    'python3 -c "import secrets; print(secrets.token_urlsafe(32))"' 12
done
unset _cred

# INTEGRATION_ENCRYPTION_KEY is GENERATED when .env holds no value, and only
# then: it encrypts stored integration credentials, so replacing an existing one
# would make them unreadable. A Fernet key is 32 random bytes, URL-safe base64,
# which needs only the standard library. It is never printed.
if [[ -n "$(env_file_nonempty_value INTEGRATION_ENCRYPTION_KEY)" ]]; then
  heal_duplicate_env_var INTEGRATION_ENCRYPTION_KEY
else
  if ! command -v python3 >/dev/null 2>&1; then
    echo "ERROR: INTEGRATION_ENCRYPTION_KEY is empty and python3 is not available to generate one." >&2
    echo "  Set it in .env to 32 random bytes, URL-safe base64 encoded." >&2
    exit 1
  fi
  _key="$(python3 -c 'import base64,os; print(base64.urlsafe_b64encode(os.urandom(32)).decode())')"
  upsert_env_var INTEGRATION_ENCRYPTION_KEY "${_key}"
  unset _key
  echo "Generated INTEGRATION_ENCRYPTION_KEY and wrote it to .env (it was empty)."
  echo "  Back up .env: stored integration credentials cannot be read without this key."
fi

# Attachment storage is the operator's decision, so this stops rather than
# choosing. The API refuses to start without one; say so here, before any
# container runs, instead of only in the api-init log.
_is_true() {
  case "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" in
    true|on|ok|y|yes|1) return 0 ;;
  esac
  return 1
}
_storage_ok=false
_backend="$(env_file_value TRUEPPM_DEFAULT_FILE_STORAGE)"
case "${_backend}" in
  ""|django.core.files.storage.FileSystemStorage|django.core.files.storage.filesystem.FileSystemStorage) ;;
  storages.backends.s3.S3Storage|storages.backends.s3boto3.S3Boto3Storage)
    [[ -n "$(env_file_value TRUEPPM_S3_BUCKET_NAME)" ]] && _storage_ok=true ;;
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
if [[ "${TLS_MODE}" == "letsencrypt" ]]; then
  upsert_env_var COMPOSE_PROFILES letsencrypt
  echo "Enabled COMPOSE_PROFILES=letsencrypt in .env (certbot renewal service)."
else
  # Switching away from Let's Encrypt: drop the profile so a certbot with no
  # lineage to renew is not left running. Only removed when it still holds the
  # exact value this script wrote.
  remove_env_var_if COMPOSE_PROFILES letsencrypt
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
