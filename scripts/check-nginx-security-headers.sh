#!/usr/bin/env bash
# Cross-deployment-path nginx hardening parity gate (#2849).
#
# TruePPM ships the SPA behind nginx from FIVE separate configs, and nothing has
# ever compared them to each other:
#
#   1. nginx/app.conf.template        compose prod, TLS  (:443)
#   2. nginx/app-http.conf.template   compose prod, plain HTTP
#   3. nginx/demo.conf.template       compose public demo
#   4. packages/web/nginx.conf        BAKED INTO the published web image
#   5. packages/helm/templates/web/configmap.yaml  (prod + demo branches — three
#      mutually exclusive `default.conf` renders: production, demo share-link
#      (demo.enabled), demo interactive (demo.interactive, #4426) — each checked
#      via its own `check_helm` call in run_check(); all three, not two, or a
#      real regression in whichever one is left out renders unchecked by the
#      actual gate while still passing --self-test's synthesized fixtures)
#
# Two defects came straight out of that: the Helm production branch — the path
# the docs recommend for production — served index.html and every JS bundle with
# ZERO security response headers while both compose paths set four, and the
# image-baked config still proxied /admin/ wide open and unthrottled long after
# #2569 hardened the three *rendered* configs. Both are the same shape: a fix
# applied at its instances, with nothing enumerating the instances as a set.
#
# Django's XFrameOptionsMiddleware / SECURE_CONTENT_TYPE_NOSNIFF / CSP middleware
# only decorate responses DJANGO produces. index.html and the bundles come off
# disk from nginx and never touch Django, so these headers are the only ones the
# document that runs the whole application ever carries.
#
# Invariants, asserted on every config above:
#
#   (#3851) Every SPA server block, and every location that adds a header, sends
#      a `Permissions-Policy` whose value denies camera, microphone, geolocation,
#      payment and usb with `()`.
#
#   A. Every server block that serves the SPA (identified by a `try_files …
#      /index.html` fallback — the ACME/redirect listener is correctly exempt)
#      sets all four of:
#        - add_header X-Frame-Options        "DENY"     always
#        - add_header X-Content-Type-Options "nosniff"  always
#        - add_header Referrer-Policy        "…"        always
#        - add_header Content-Security-Policy "…"       always
#      The CSP must contain `default-src 'self'` and `frame-ancestors 'none'`.
#      The Referrer-Policy must be one that never discloses a path cross-origin
#      (`no-referrer`, `same-origin`, `strict-origin`, `origin`, or
#      `strict-origin-when-cross-origin`) — `unsafe-url` and the
#      `*-when-downgrade` family send the full URL to other origins, which is the
#      third of the three export paths #3553 closed for the password-reset
#      credential and remains open for every other route.
#      `always` is load-bearing: without it nginx skips the header on 4xx/5xx.
#   B. Any server block that terminates TLS (`listen … ssl`) additionally sets
#      Strict-Transport-Security. Plain-HTTP listeners are exempt — HSTS over a
#      non-secure transport is ignored by browsers (RFC 6797 §8.1).
#   C. Every `location /admin/` in every config is fail-closed: either it
#      `return`s (404 — the path does not exist on the public listener), or it
#      pairs a `deny all` with a `limit_req`. An /admin/ proxy with neither is
#      an unthrottled credential-guessing surface against the superuser the
#      bootstrap step guarantees exists (#2569).
#   D. Caching parity (#4350). Hashed filenames make the hit and miss cases
#      opposite: a hit is safe to cache forever (a new build ships under a new
#      hash), while a miss must never be cached by any CDN in the path — a
#      transient 404 for a chunk a rolling pod has not finished serving yet,
#      cached for the CDN's default TTL, would outlive the rollout itself.
#      Checked PER LOCATION, not just "present somewhere in the block" like A
#      above — this is exactly where nginx's replace-not-merge `add_header`
#      drops the server-level security headers, so each location asserted
#      here must carry the full A-set header baseline (and HSTS, where TLS
#      terminates) AS WELL AS its Cache-Control:
#        - `location = /index.html` (the SPA shell, reached directly and via
#          every `try_files … /index.html` fallback): `Cache-Control: no-cache`
#        - `location /assets/` (hashed build output, a cache hit):
#          `Cache-Control: public, max-age=31536000, immutable`
#        - the named location `/assets/`'s `try_files` falls back to on a
#          miss (never a bare `=404` — nginx cannot attach a header to that):
#          `Cache-Control: no-store`, and it must still `return 404`.
#        - `location = /sw.js` and `location = /manifest.webmanifest` (the
#          PWA worker and manifest, ADR-1523): `Cache-Control: no-cache`
#   E. X-Forwarded-Proto overwrite guard (#4426 — reopens #3191 finding #4). A
#      plain-HTTP listener (no `listen … ssl`) in every config this script checks
#      ships behind SOME TLS-terminating upstream the operator controls (a compose
#      load balancer, a Cloudflare Tunnel, a Helm ingress) — see each template's own
#      comment for which. `proxy_set_header X-Forwarded-Proto $scheme` there
#      unconditionally overwrites whatever that upstream already set with "http",
#      because this nginx's own $scheme is never "https" on a plain-HTTP listener.
#      That is not a hardening gap, it is a correctness bug: Django's
#      SECURE_PROXY_SSL_HEADER then disagrees with the browser's actual scheme, and
#      the same-origin check behind token refresh 403s on every reload behind such a
#      proxy. A `listen … ssl` block is the opposite case — nginx terminates TLS
#      itself there, so $scheme is already correct, and trusting a client-supplied
#      header instead would let a plain-HTTP client spoof "https".
#   F. Map definition parity (#4426). Anywhere a config proxies with
#      `X-Forwarded-Proto $forwarded_proto` it must also define
#      `map $http_x_forwarded_proto $forwarded_proto { … }` — an undefined nginx
#      variable is a startup error, not a soft failure — and that map must be
#      defined exactly ONCE per rendered file: `map` is http-context only, so a
#      second definition in the same file is also a startup error, this time from a
#      duplicate. (Each of the Helm ConfigMap's three branches renders its own,
#      mutually exclusive `default.conf`, so one map per branch is one map per file,
#      not three.)
#   G. Scheme forwarding (#3522). Every `location /api/` and `location /ws/` that
#      proxies upstream must set X-Forwarded-Proto (E/F police the value; this
#      polices presence). The Helm production branch and the baked web image
#      omitted it entirely.
#
#   H. Share-token pages (#5155). The `/share/*` URL path is the token, so every
#      SPA server block has a `location ^~ /share/` that serves index.html from
#      THAT location (`try_files /index.html =404` — a final-argument fallback
#      would redirect internally and take `= /index.html`'s headers) with exactly
#      one Referrer-Policy, `no-referrer`, plus the full header set and
#      `Cache-Control: no-cache`. And every server block, including a redirect-only
#      listener, logs with the `trueppm_redacted` format so the token in the
#      request line is not written to the access log.
#
# The Helm renders (all THREE branches — production, demo share-link, demo
# interactive, #4426) are included by shelling out to `helm template`. If helm
# is not on PATH the static configs are still checked and the Helm renders are
# reported as SKIPPED — the CI job runs in an image that has helm, so the full
# set is always covered there.
#
# Exit codes:
#   0  every config satisfies the baseline
#   1  a violation
#   2  invocation / setup error (a config file has gone missing or unparseable)
#
# Modes:
#   bash scripts/check-nginx-security-headers.sh             # check the tree
#   bash scripts/check-nginx-security-headers.sh --self-test # synthesized fixtures

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHART="packages/helm"

# shellcheck source-path=SCRIPTDIR source=lib/helm-render-provenance.sh
. "$REPO_ROOT/scripts/lib/helm-render-provenance.sh"

violations=0
checked_blocks=0
checked_admin=0
skipped_helm=0

note()  { echo "  $*"; }
viol()  { echo "VIOLATION [$1]: ${*:2}" >&2; violations=$((violations + 1)); }

# ── Block extraction ─────────────────────────────────────────────────────────
# Emit "<block-index>\t<line>" for every line inside a top-level `server { … }`.
# Brace-counted rather than line-anchored so an added nested block (map, if,
# location) cannot shift the boundary. Deliberately tolerant of the `server`
# keyword and its brace being on separate lines.
split_server_blocks() {
  awk '
    {
      line = $0
      if (!inblk && (line ~ /^[ \t]*server[ \t]*\{/ || line ~ /^[ \t]*server[ \t]*$/)) {
        blk++; inblk = 1; depth = 0; opened = 0
      }
      if (inblk) {
        print blk "\t" line
        tmp = line
        o = gsub(/\{/, "{", tmp)
        c = gsub(/\}/, "}", tmp)
        if (o > 0) opened = 1
        depth += o - c
        if (opened && depth <= 0) inblk = 0
      }
    }
  '
}

# Lines at depth 1 of a server block: its own directives, no nested block's.
server_level_lines() {
  awk '
    {
      tmp = $0
      o = gsub(/\{/, "{", tmp); c = gsub(/\}/, "}", tmp)
      if (depth == 1 && o == 0) print
      depth += o - c
    }
  '
}

# Body of a `location <path>` block, brace-position-independent (the opening
# brace may sit on the location line or the next one).
location_body() {
  local want="$1"
  awk -v want="$want" '
    function loc_path(line) {
      sub(/^[ \t]*location[ \t]+/, "", line)
      sub(/[ \t]*\{.*$/, "", line)
      sub(/^(=|\^~|~\*|~)[ \t]+/, "", line)
      gsub(/^[ \t]+|[ \t]+$/, "", line)
      return line
    }
    {
      if (state == 0 && $0 ~ /^[ \t]*location[ \t]+/) {
        path = loc_path($0); depth = 0; state = 1; buf = ""
      }
      if (state >= 1) {
        buf = buf $0 "\n"
        tmp = $0
        n = gsub(/\{/, "{", tmp); m = gsub(/\}/, "}", tmp)
        if (n > 0 && state == 1) state = 2
        depth += n - m
        if (state == 2 && depth <= 0) {
          if (path == want) printf "%s", buf
          state = 0
        }
      }
    }
  '
}

# (D, #4350) Assert a single Cache-Control line in a location body matches the
# required policy. $4 is a grep -E pattern for the VALUE (not just presence) —
# the whole point of invariant D is that the wrong policy on the wrong location
# (e.g. `immutable` on the shell, or `no-cache` on a hashed asset) is exactly as
# wrong as no policy at all.
assert_cache_control() {
  local label="$1" idx="$2" where="$3" body="$4" want_pattern="$5"
  local cc
  cc="$(grep -E 'add_header[ \t]+Cache-Control' <<<"$body" || true)"
  if [ -z "$cc" ]; then
    viol "$label" "SPA server block #$idx's \`$where\` sets no Cache-Control (#4350)."
    return
  fi
  grep -q 'always' <<<"$cc" \
    || viol "$label" "SPA server block #$idx's \`$where\` sets Cache-Control without \`always\` — nginx then omits it on a non-2xx/3xx response."
  grep -qE "$want_pattern" <<<"$cc" \
    || viol "$label" "SPA server block #$idx's \`$where\` Cache-Control does not match the required policy (want: $want_pattern) (#4350)."
}

# (D, #4350) Re-assert the invariant-A header baseline INSIDE a location body.
# `add_header` is replace-not-merge per location (#2849): the moment a location
# sets its own Cache-Control it silently drops every server-level header unless
# it repeats them, so this must be checked location-by-location, not just
# "somewhere in the server block" the way invariant A's own checks run. $4
# (has_tls) additionally requires Strict-Transport-Security when the server
# block terminates TLS, for the same replace-not-merge reason.
assert_location_header_set() {
  local label="$1" idx="$2" where="$3" body="$4" has_tls="$5"
  grep -qE 'add_header[ \t]+X-Frame-Options[ \t]+"?DENY"?[ \t]+always' <<<"$body" \
    || viol "$label" "SPA server block #$idx's \`$where\` sets its own add_header but drops X-Frame-Options — add_header is replace-not-merge per location (#2849, #4350)."
  grep -qE 'add_header[ \t]+X-Content-Type-Options[ \t]+"?nosniff"?[ \t]+always' <<<"$body" \
    || viol "$label" "SPA server block #$idx's \`$where\` sets its own add_header but drops X-Content-Type-Options (#2849, #4350)."
  grep -qE 'add_header[ \t]+Referrer-Policy[ \t]+"?(no-referrer|same-origin|strict-origin|origin|strict-origin-when-cross-origin)"?[ \t]+always' <<<"$body" \
    || viol "$label" "SPA server block #$idx's \`$where\` sets its own add_header but drops (or weakens) Referrer-Policy (#2849, #4350)."
  assert_permissions_policy "$label" "$idx" "\`$where\`" "$body"
  grep -qE 'add_header[ \t]+Content-Security-Policy' <<<"$body" \
    || viol "$label" "SPA server block #$idx's \`$where\` sets its own add_header but drops Content-Security-Policy (#2849, #4350)."
  if [ "$has_tls" = "1" ]; then
    grep -qE 'add_header[ \t]+Strict-Transport-Security' <<<"$body" \
      || viol "$label" "SPA server block #$idx's \`$where\` terminates TLS but its own add_header drops Strict-Transport-Security (#2849, #4350)."
  fi
}

# (E, #4426) A plain-HTTP server block must never overwrite X-Forwarded-Proto
# with $scheme — see invariant E in the header comment for why. A TLS-terminating
# block is the opposite case and is expected to set $scheme; that direction is
# not asserted here (not every TLS block proxies /api/, and the absence of a
# header is not this gate's concern — #2849/#2569 already cover what TLS blocks
# must set).
assert_forwarded_proto_not_overwritten() {
  local label="$1" idx="$2" body="$3" has_tls="$4"
  [ "$has_tls" = "1" ] && return
  grep -qE 'X-Forwarded-Proto[ \t]+\$scheme[ \t]*;' <<<"$body" \
    && viol "$label" "server block #$idx sets \`X-Forwarded-Proto \$scheme\` on a plain-HTTP listener — this OVERWRITES a correct value from a TLS-terminating upstream with \"http\" (#3191 finding #4, reopened #4426). Use the \$forwarded_proto map instead."
  return 0
}

# (F, #4426) Map definition parity, checked over the WHOLE config text (map is
# http-context, not server-context, so this runs once per file/variant rather
# than per server block).
assert_forwarded_proto_map() {
  local label="$1" text="$2"
  local uses map_count
  uses="$(grep -cE 'X-Forwarded-Proto[ \t]+\$forwarded_proto' <<<"$text" || true)"
  map_count="$(grep -cE '^[ \t]*map[ \t]+\$http_x_forwarded_proto[ \t]+\$forwarded_proto[ \t]*\{' <<<"$text" || true)"
  if [ "$uses" -gt 0 ] && [ "$map_count" -eq 0 ]; then
    viol "$label" "proxies with \$forwarded_proto but defines no \`map \$http_x_forwarded_proto \$forwarded_proto { … }\` — nginx fails to start on an undefined variable (#4426)."
  fi
  if [ "$map_count" -gt 1 ]; then
    viol "$label" "defines the \$forwarded_proto map $map_count time(s) in one file — \`map\` is http-context only, so more than one definition is an nginx startup error, not a harmless duplicate (#4426)."
  fi
  return 0
}

# (G, #3522) Every `location /api/`, `/ws/` and `/admin/` that proxies upstream
# must forward X-Forwarded-Proto AND X-Forwarded-For. The Helm production branch
# and the baked web image proxied /api with no scheme at all, so a TLS-terminating
# LB in front of the web tier left Django seeing plain HTTP (#3191's symptoms, no
# HSTS and http:// URLs), and without X-Forwarded-For every client looked like the
# web pod (per-IP throttles collapsed). A `/admin/` that is a fail-closed
# `return 404` (the baked image) has no proxy_pass and is not flagged; Helm
# production's permitted /admin/ proxy is. Checked over the whole file with awk;
# brace depth keeps a nested `if { }` from ending the block early.
assert_proxy_forwards_proto() {
  local label="$1" text="$2" missing
  missing="$(awk '
    /^[ \t]*location[ \t]+(\^~[ \t]+)?\/(api|ws|admin)\/[ \t]*\{?[ \t]*$/ { inloc=1; depth=0; proxied=0; xfp=0; xff=0; name=$0 }
    inloc {
      if ($0 ~ /proxy_pass/) proxied=1
      if ($0 ~ /X-Forwarded-Proto/) xfp=1
      if ($0 ~ /X-Forwarded-For/) xff=1
      n=gsub(/\{/,"{"); m=gsub(/\}/,"}"); depth+=n-m
      if (depth<=0 && ($0 ~ /\}/)) {
        if (proxied && (!xfp || !xff)) {
          gsub(/^[ \t]+|[ \t]*\{?[ \t]*$/,"",name)
          if (!xfp) print name "|X-Forwarded-Proto"
          if (!xff) print name "|X-Forwarded-For"
        }
        inloc=0
      }
    }' <<<"$text")"
  if [ -n "$missing" ]; then
    local why
    while IFS='|' read -r loc hdr; do
      if [ "$hdr" = "X-Forwarded-Proto" ]; then
        why="behind a TLS-terminating LB Django sees plain HTTP (no HSTS, http:// absolute URLs, redirect loop under TRUEPPM_SECURE_SSL_REDIRECT)"
      else
        why="every client appears to be the web pod, so per-IP throttles collapse into one shared bucket"
      fi
      viol "$label" "\`$loc\` proxies upstream without forwarding $hdr — $why (#3522)."
    done <<<"$missing"
  fi
  return 0
}

# (H, #5155) Share pages. $3 is the location body, $4 is has_tls.
assert_share_location() {
  local label="$1" idx="$2" share="$3" has_tls="$4" policies
  if [ -z "$share" ]; then
    viol "$label" "SPA server block #$idx has no \`location ^~ /share/\` — share pages inherit the site-wide Referrer-Policy, so the token in the path reaches the Referer header (#5155)."
    return 0
  fi
  grep -qE '(^|[ \t{])try_files[ \t]+/index\.html[ \t]+=404[ \t]*;' <<<"$share" \
    || viol "$label" "SPA server block #$idx's \`/share/\` must \`try_files /index.html =404;\` — any other form can redirect internally and drop this location's headers (#5155)."
  policies="$(grep -E 'add_header[ \t]+Referrer-Policy' <<<"$share" || true)"
  if [ "$(grep -c . <<<"$policies")" != "1" ] \
    || ! grep -qE 'Referrer-Policy[ \t]+"no-referrer"[ \t]+always[ \t]*;' <<<"$policies"; then
    viol "$label" "SPA server block #$idx's \`/share/\` must set exactly one \`Referrer-Policy \"no-referrer\" always\` (#5155)."
  fi
  assert_cache_control "$label" "$idx" "location /share/" "$share" 'no-cache'
  assert_location_header_set "$label" "$idx" "location /share/" "$share" "$has_tls"
  return 0
}

# (A, #3851) Permissions-Policy: assert the VALUE. Each feature the app never
# uses must be denied to every origin — `camera=*` or `camera=(self)` is a header
# that is present and grants the thing it exists to refuse.
assert_permissions_policy() {
  local label="$1" idx="$2" where="$3" body="$4" line feature
  line="$(grep -E 'add_header[ \t]+Permissions-Policy' <<<"$body" || true)"
  if [ -z "$line" ]; then
    viol "$label" "SPA server block #$idx $where sets no Permissions-Policy (#3851)."
    return 0
  fi
  grep -qE '"[ \t]+always[ \t]*;' <<<"$line" \
    || viol "$label" "SPA server block #$idx $where sets Permissions-Policy without \`always\` (#3851)."
  for feature in camera microphone geolocation payment usb; do
    grep -qE "[\" ]$feature=\(\)[,\"]" <<<"$line" \
      || viol "$label" "SPA server block #$idx $where Permissions-Policy does not deny $feature with \`$feature=()\` (#3851)."
  done
  return 0
}

# (I, #3852) Edge rate limits. Run over the real configs only (check_file /
# check_helm), with its own self-test fixtures. A server block that proxies /api/
# must limit the unauthenticated auth endpoints — either the nested auth regex
# location, or each of the interactive demo's three exact carve-outs — and one
# that proxies /ws/ must limit the handshake. Every proxying `location /api/` and
# share-link location must also carry the coarse `trueppm_api` limit on its OWN
# level (a limit only in a nested location covers nothing else). Refusals are 429,
# not nginx's 503.
#
# Only where nginx can see the real client (#3852 audit): a zone keyed on
# $binary_remote_addr behind a load balancer, ingress or tunnel puts every user
# in ONE bucket, so one anonymous client can lock everybody out of sign-in. A
# `trueppm_` zone may therefore key on the peer address only when the rendering
# is directly exposed (the caller passes "direct") or declares a trusted proxy
# with `set_real_ip_from`. Otherwise it must key on `$trueppm_rl_key`, a map that
# is empty (nginx does not account an empty key) unless the peer is a trusted
# proxy — or declare no edge limits at all, which leaves the DRF throttles.
# A rendering that can see the client must carry the full set.
AUTH_LOCATION='^/api/v1/(auth/(token|logout|password/reset|oidc)|workspace/invites/accept)/'

assert_limited() {
  local label="$1" where="$2" zone="$3" body="$4"
  grep -qE "(^|[ {])limit_req +zone=$zone +burst=[0-9]+ +nodelay *;" <<<"$body" \
    || viol "$label" "$where has no \`limit_req zone=$zone burst=… nodelay\` (#3852)."
  grep -qE '(^|[ {])limit_req_status +429 *;' <<<"$body" \
    || viol "$label" "$where does not set \`limit_req_status 429\` (#3852)."
  return 0
}

assert_edge_rate_limits() {
  local label="$1" text="$2" exposure="${3:-}" blocks idx body api ws exact path zone
  local peer_ok=0 gated=0
  if [ "$exposure" = direct ] \
    || grep -qE '^[[:space:]]*set_real_ip_from[[:space:]]+[^[:space:];]+[[:space:]]*;' <<<"$text"; then
    peer_ok=1
  fi
  if grep -qE '^ *limit_req_zone +\$trueppm_rl_key +zone=trueppm_' <<<"$text"; then
    gated=1
    grep -qE '^ *map +[^ ]+ +\$trueppm_rl_key *\{' <<<"$text" \
      || viol "$label" "keys a zone on \$trueppm_rl_key but no \`map\` defines it (#3852)."
  fi
  if [ "$peer_ok" = 0 ] && grep -qE '^ *limit_req_zone +\$binary_remote_addr +zone=trueppm_' <<<"$text"; then
    viol "$label" "keys a trueppm_ zone on \$binary_remote_addr with no trusted proxy (set_real_ip_from) and is not directly exposed: behind a proxy every client shares one bucket, so one client can lock out sign-in for all (#3852)."
  fi
  if [ "$peer_ok" = 0 ] && [ "$gated" = 0 ] && ! grep -qE 'limit_req +zone=trueppm_' <<<"$text"; then
    return 0 # edge limits off by design: nginx cannot see the client here
  fi
  blocks="$(printf '%s\n' "$text" | split_server_blocks)"
  for idx in $(printf '%s\n' "$blocks" | cut -f1 | sort -un); do
    body="$(printf '%s\n' "$blocks" | awk -F'\t' -v b="$idx" '$1 == b { sub(/^[^\t]*\t/, ""); print }')"
    for path in /api/ /api/v1/share/; do
      api="$(printf '%s\n' "$body" | location_body "$path")"
      if grep -q 'proxy_pass' <<<"$api"; then
        assert_limited "$label" "location $path (its own level)" trueppm_api \
          "$(printf '%s\n' "$api" | server_level_lines)"
      fi
    done
    api="$(printf '%s\n' "$body" | location_body "/api/")"
    ws="$(printf '%s\n' "$body" | location_body "/ws/")"
    if grep -q 'proxy_pass' <<<"$api"; then
      exact="$(printf '%s\n' "$body" | location_body "/api/v1/auth/token/")"
      if [ -n "$exact" ]; then
        for path in /api/v1/auth/token/ /api/v1/auth/token/refresh/ /api/v1/auth/logout/; do
          assert_limited "$label" "location = $path" trueppm_auth \
            "$(printf '%s\n' "$body" | location_body "$path")"
        done
      else
        # Nested: drop /api/'s opening line so location_body sees the inner block.
        assert_limited "$label" "the auth location under /api/" trueppm_auth \
          "$(sed 1d <<<"$api" | location_body "$AUTH_LOCATION")"
      fi
    fi
    if grep -q 'proxy_pass' <<<"$ws"; then
      assert_limited "$label" "location /ws/" trueppm_ws "$ws"
    fi
  done
  for zone in trueppm_auth trueppm_ws trueppm_api; do
    if grep -qE "limit_req +zone=$zone " <<<"$text" \
      && ! grep -qE "^ *limit_req_zone +\\\$(binary_remote_addr|trueppm_rl_key) +zone=$zone:" <<<"$text"; then
      viol "$label" "uses zone $zone but declares no \`limit_req_zone\` for it (#3852)."
    fi
  done
  return 0
}

# ── Per-config assertions ────────────────────────────────────────────────────
# Every assertion feeds grep with a here-string, never `printf "$x" | grep -q`.
# Under `set -o pipefail` the pipe form reports a PRESENT line as missing: grep
# exits on its first match, the still-writing printf takes SIGPIPE (141), and
# that becomes the pipeline's status. It reded CI on unchanged trees, dropping a
# different header each time (#3758). The self-test scans for the pattern.
check_config() {
  local label="$1" text="$2"

  # (F, #4426) Over the WHOLE file, not per server block — `map` is http-context.
  assert_forwarded_proto_map "$label" "$text"
  assert_proxy_forwards_proto "$label" "$text"

  local blocks
  blocks="$(printf '%s\n' "$text" | split_server_blocks)"
  if [ -z "$blocks" ]; then
    echo "ERROR: no server blocks parsed from '$label' — has the format changed?" >&2
    return 2
  fi

  local idx body
  for idx in $(printf '%s\n' "$blocks" | cut -f1 | sort -un); do
    body="$(printf '%s\n' "$blocks" | awk -F'\t' -v b="$idx" '$1 == b { sub(/^[^\t]*\t/, ""); print }')"

    # (C) /admin/ must be fail-closed wherever it appears — including on a
    #     listener that serves no documents.
    local admin
    admin="$(printf '%s\n' "$body" | location_body "/admin/" || true)"
    if [ -n "$admin" ]; then
      checked_admin=$((checked_admin + 1))
      if grep -qE '(^|[ \t{])return[ \t]+[0-9]' <<<"$admin"; then
        : # closed outright — the path does not exist on this listener
      else
        grep -qE '(^|[ \t{])deny[ \t]+all[ \t]*;' <<<"$admin" \
          || viol "$label" "location /admin/ proxies without a \`deny all\` — a default install publishes the Django admin login (#2569)."
        grep -q 'limit_req[ \t]' <<<"$admin" \
          || viol "$label" "location /admin/ proxies without a \`limit_req\` — Django admin is a plain Django view, so no DRF throttle covers it (#2569)."
      fi
    fi

    # (H, #5155) Every listener logs share tokens redacted, redirect-only ones too:
    # the plain-HTTP 301 listener receives the full share URL.
    grep -qE '(^|[ \t{])access_log +[^ ;]+ +trueppm_redacted *;' <<<"$body" \
      || viol "$label" "server block #$idx does not \`access_log … trueppm_redacted\` — share tokens are written to its access log (#5155)."

    # (A) Only blocks that actually serve the SPA document need the header set.
    #     The compose :80 ACME/redirect listener serves no document and is exempt.
    grep -q 'try_files.*index\.html' <<<"$body" || continue
    checked_blocks=$((checked_blocks + 1))

    grep -qE 'add_header[ \t]+X-Frame-Options[ \t]+"?DENY"?[ \t]+always' <<<"$body" \
      || viol "$label" "SPA server block #$idx does not set \`add_header X-Frame-Options \"DENY\" always\` — the document is framable for clickjacking."
    grep -qE 'add_header[ \t]+X-Content-Type-Options[ \t]+"?nosniff"?[ \t]+always' <<<"$body" \
      || viol "$label" "SPA server block #$idx does not set \`add_header X-Content-Type-Options \"nosniff\" always\`."

    # Permissions-Policy (#3851), on the SERVER level only: a copy inside one
    # location must not satisfy the check for every other response.
    assert_permissions_policy "$label" "$idx" "at server level" \
      "$(printf '%s\n' "$body" | server_level_lines)"

    # Referrer-Policy (#3553). The value matters, not just the presence: a policy
    # that discloses the path cross-origin is the leak this header exists to stop.
    local refpol
    refpol="$(printf '%s\n' "$body" | grep -E 'add_header[ \t]+Referrer-Policy' || true)"
    if [ -z "$refpol" ]; then
      viol "$label" "SPA server block #$idx sets no Referrer-Policy — a navigation off any TruePPM page then sends the full URL to the destination origin (#3553)."
    else
      grep -q 'always' <<<"$refpol" \
        || viol "$label" "SPA server block #$idx sets a Referrer-Policy without \`always\` — nginx then omits it on every 4xx/5xx response."
      grep -qE '"?(no-referrer|same-origin|strict-origin|origin|strict-origin-when-cross-origin)"?[ \t]+always' <<<"$refpol" \
        || viol "$label" "SPA server block #$idx Referrer-Policy discloses the full URL cross-origin — use one of no-referrer / same-origin / strict-origin / origin / strict-origin-when-cross-origin (#3553)."
    fi

    local csp
    csp="$(printf '%s\n' "$body" | grep -E 'add_header[ \t]+Content-Security-Policy' || true)"
    if [ -z "$csp" ]; then
      viol "$label" "SPA server block #$idx sets no Content-Security-Policy."
    else
      grep -q 'always' <<<"$csp" \
        || viol "$label" "SPA server block #$idx sets a CSP without \`always\` — nginx then omits it on every 4xx/5xx response."
      grep -q "default-src 'self'" <<<"$csp" \
        || viol "$label" "SPA server block #$idx CSP has no \`default-src 'self'\` baseline."
      grep -q "frame-ancestors 'none'" <<<"$csp" \
        || viol "$label" "SPA server block #$idx CSP has no \`frame-ancestors 'none'\` (the modern counterpart to X-Frame-Options)."
    fi

    # (B) HSTS only where TLS actually terminates.
    local has_tls=0
    if grep -qE '(^|[ \t{])listen[ \t].*ssl' <<<"$body"; then
      has_tls=1
      grep -qE 'add_header[ \t]+Strict-Transport-Security' <<<"$body" \
        || viol "$label" "SPA server block #$idx terminates TLS but sets no Strict-Transport-Security."
    fi

    # (E, #4426) X-Forwarded-Proto must not be overwritten on a plain-HTTP block.
    assert_forwarded_proto_not_overwritten "$label" "$idx" "$body" "$has_tls"

    # (H, #5155) Share pages.
    assert_share_location "$label" "$idx" \
      "$(printf '%s\n' "$body" | location_body "/share/" || true)" "$has_tls"

    # (D, #4350) Caching parity, checked per location — see the header comment.
    local idxhtml assets fallback assets404
    idxhtml="$(printf '%s\n' "$body" | location_body "/index.html" || true)"
    if [ -z "$idxhtml" ]; then
      viol "$label" "SPA server block #$idx has no \`location = /index.html\` — the shell has no Cache-Control override, so a browser applies heuristic freshness and can keep serving a pre-upgrade shell after a rollout ends (#4350)."
    else
      assert_cache_control "$label" "$idx" "location = /index.html" "$idxhtml" 'no-cache'
      assert_location_header_set "$label" "$idx" "location = /index.html" "$idxhtml" "$has_tls"
    fi

    # (D, ADR-1523) The PWA worker and manifest revalidate like the shell.
    local pwa_path pwa_body
    for pwa_path in /sw.js /manifest.webmanifest; do
      pwa_body="$(printf '%s\n' "$body" | location_body "$pwa_path" || true)"
      if [ -z "$pwa_body" ]; then
        viol "$label" "SPA server block #$idx has no \`location = $pwa_path\` — the installed app's worker/manifest falls through to \`location /\` with no Cache-Control, so a browser can apply heuristic freshness and delay updates and the kill switch (ADR-1523)."
      else
        assert_cache_control "$label" "$idx" "location = $pwa_path" "$pwa_body" 'no-cache'
        assert_location_header_set "$label" "$idx" "location = $pwa_path" "$pwa_body" "$has_tls"
      fi
    done

    assets="$(printf '%s\n' "$body" | location_body "/assets/" || true)"
    if [ -z "$assets" ]; then
      viol "$label" "SPA server block #$idx has no \`location /assets/\` — hashed build output has no explicit caching policy (#4350)."
    else
      assert_cache_control "$label" "$idx" "location /assets/" "$assets" 'public.*max-age=31536000.*immutable'
      assert_location_header_set "$label" "$idx" "location /assets/" "$assets" "$has_tls"

      # The try_files fallback target names the location that must carry
      # `no-store` — nginx cannot attach a header to a bare `=404` error code,
      # so that shape is itself a violation, not just a missing-fallback one.
      fallback="$(awk '/try_files[ \t]/ { for (i = 1; i <= NF; i++) f = $i; sub(/;$/, "", f); print f; exit }' <<<"$assets")"
      if [ -z "$fallback" ]; then
        viol "$label" "SPA server block #$idx's \`location /assets/\` has no \`try_files\` fallback — the hashed-asset 404 contract (#4341) depends on it."
      elif [ "$fallback" = "=404" ]; then
        viol "$label" "SPA server block #$idx's \`location /assets/\` falls back to a bare \`=404\` — nginx cannot attach a \`no-store\` Cache-Control to that, so a CDN can cache a transient miss during a rollout (#4350). Fall back to a named location instead."
      else
        assets404="$(printf '%s\n' "$body" | location_body "$fallback" || true)"
        if [ -z "$assets404" ]; then
          viol "$label" "SPA server block #$idx's \`location /assets/\` falls back to \`$fallback\`, which is not defined as its own location in this server block."
        else
          assert_cache_control "$label" "$idx" "location $fallback" "$assets404" 'no-store'
          assert_location_header_set "$label" "$idx" "location $fallback" "$assets404" "$has_tls"
          grep -qE '(^|[ \t{])return[ \t]+404' <<<"$assets404" \
            || viol "$label" "SPA server block #$idx's \`$fallback\` does not \`return 404\` — the hashed-asset miss contract (#4341) depends on it answering a real 404."
        fi
      fi
    fi
  done
  return 0
}

check_file() {
  local label="$1" path="$2"
  if [ ! -f "$path" ]; then
    echo "ERROR: expected nginx config not found: $path" >&2
    return 2
  fi
  local before="$violations"
  check_config "$label" "$(cat "$path")"
  assert_edge_rate_limits "$label" "$(cat "$path")" "${3:-}"
  if [ "$violations" -gt "$before" ]; then
    file_provenance "$label" "$path"
  fi
}

# A file-read target has no render to blame, so the only question is whether the
# bytes asserted on are the committed bytes (#3331). The helm provenance dump
# cannot answer that — it examines a different path entirely, and once printed a
# clean verdict under a file-read violation it had never looked at.
sha256_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi | cut -d' ' -f1
}

file_provenance() {
  local label="$1" path="$2" disk head="" why=""
  {
    echo ""
    echo "--- file provenance: $label (#3331, #3758) ---"
    disk="$(sha256_stdin <"$path" || echo '(unavailable)')"
    # Test that HEAD:<path> is readable BEFORE hashing it: hashing the empty
    # output of a failed `git show` would read as a mismatch and blame the
    # checkout for a git that could not run. safe.directory='*': root in a
    # CI container may not own the checkout, and git then refuses to read it.
    if why="$(git -c safe.directory='*' cat-file -e "HEAD:$path" 2>&1)"; then
      head="$(git -c safe.directory='*' show "HEAD:$path" | sha256_stdin)"
    fi
    echo "  path              : $path"
    echo "  on-disk sha256    : $disk"
    echo "  HEAD sha256       : ${head:-(unavailable)}"
    if [ -z "$head" ]; then
      echo "  VERDICT: could not read HEAD:$path, so nothing was compared. This says"
      echo "           nothing either way about the checkout. git said:"
      printf '%s\n' "${why:-(nothing)}" | sed 's/^/             /'
    elif [ "$disk" = "$head" ]; then
      echo "  VERDICT: the gate read the committed bytes. If the lines below confirm the"
      echo "           violation, it is real: fix the config. If the line the violation"
      echo "           calls missing IS printed below, the assertion itself misfired —"
      echo "           retry the job and add its URL to #3758."
    else
      echo "  VERDICT: STALE OR MODIFIED CHECKOUT — the bytes on disk are NOT the"
      echo "           committed file. Locally that is an uncommitted edit; in CI the"
      echo "           checkout is not what the pipeline is testing — RETRY THE JOB and"
      echo "           add its URL to #3331."
    fi
    echo "  listen / try_files / add_header lines on disk:"
    grep -nE '^[[:space:]]*(listen|try_files|add_header)[[:space:]]' "$path" \
      | sed 's/^/    /' || true
    echo "  /admin/ blocks on disk:"
    sed -n '/location[[:space:]]*\/admin\//,/}/p' "$path" | sed 's/^/    /' || true
    echo "--- end file provenance ---"
  } >&2 || true
}

# Render one branch of the chart's web ConfigMap and check the nginx it emits.
check_helm() {
  local label="$1"; shift
  local rendered err
  # stderr is kept apart so the provenance dump can compare these exact stdout
  # bytes against a re-render; a helm warning mixed in would read as a mismatch.
  err="$(mktemp)"
  if ! rendered="$(helm template trueppm "$CHART" --set image.tag=latest "$@" \
      --show-only templates/web/configmap.yaml 2>"$err")"; then
    echo "ERROR: helm template failed for '$label':" >&2
    cat "$err" >&2
    rm -f "$err"
    return 2
  fi
  rm -f "$err"
  # The ConfigMap carries the nginx config as a `|` block scalar under
  # data["default.conf"]. Strip the YAML wrapper so brace counting sees only
  # nginx. yq would be cleaner but is not guaranteed on PATH here.
  local conf
  conf="$(printf '%s\n' "$rendered" | awk '
    /^  default\.conf: \|/ { grab = 1; next }
    grab {
      if ($0 ~ /^[^ ]/ || ($0 ~ /^ [^ ]/)) { grab = 0; next }
      sub(/^    /, "")
      print
    }
  ')"
  if [ -z "$conf" ]; then
    echo "ERROR: could not extract data[\"default.conf\"] from the rendered '$label' ConfigMap." >&2
    return 2
  fi
  local before="$violations"
  # LIMITS_ONLY: a render made only to prove the edge limits appear (#3852).
  # check_config's $forwarded_proto test reads the no-realIpFrom map shape; the
  # realIpFrom shape is nginx -t-checked by check-helm-nginx-syntax.sh.
  [ -n "${LIMITS_ONLY:-}" ] || check_config "$label" "$conf"
  assert_edge_rate_limits "$label" "$conf"
  # Dump provenance for THIS render, with THIS render's args, next to the
  # violation it explains. Handing over the checked bytes is what lets the
  # verdict decide "the gate read something else" rather than only "helm is
  # deterministic", which was true on every false red (#3758).
  if [ "$violations" -gt "$before" ]; then
    local checked
    checked="$(mktemp)"
    printf '%s\n' "$rendered" >"$checked"
    helm_render_provenance "$CHART" "$checked" "$label" "$@"
    rm -f "$checked"
  fi
}

run_check() {
  cd "$REPO_ROOT"
  echo "nginx hardening parity — checking every deployment path's rendered config"
  echo ""

  # The TLS template terminates the client's own connection on published ports
  # 80/443, so it is the one compose rendering nginx sees the client on.
  check_file "compose prod (TLS)"  "nginx/app.conf.template" direct
  check_file "compose prod (HTTP)" "nginx/app-http.conf.template"
  check_file "compose demo"        "nginx/demo.conf.template"
  check_file "baked web image"     "packages/web/nginx.conf"

  if command -v helm >/dev/null 2>&1; then
    check_helm "helm production"
    # With a trusted proxy the edge limits must render in full (#3852).
    LIMITS_ONLY=1 check_helm "helm production (realIpFrom)" --set 'web.realIpFrom={10.0.0.0/8}'
    check_helm "helm demo (share-link)" \
      -f "$CHART/values-demo.yaml" \
      --set demo.baseUrl=https://demo.example.com \
      --set demo.shareToken.schedule=ci-schedule-token \
      --set demo.shareToken.board=ci-board-token \
      --set networkPolicy.ingressControllerConfirmed=true
    # demo.interactive (ADR-1197) is its own branch of the ConfigMap, not a
    # variant of the share-link one above — and it is the branch ADR-0658 D9
    # / ADR-1197 say try.trueppm.com actually runs. Omitting this call left
    # the #4426 production topology completely unrendered by the REAL (non
    # --self-test) run: the self-test's synthesized fixtures proved the
    # assertions work in the abstract, but nothing proved they ever looked at
    # this branch's actual rendered bytes (#4426 completeness-check finding).
    # Args mirror scripts/check-helm-nginx-syntax.sh's own demo-interactive render.
    check_helm "helm demo (interactive)" \
      -f "$CHART/values-demo.yaml" \
      --set demo.baseUrl=https://demo.example.com \
      --set demo.shareToken.schedule=ci-schedule-token \
      --set demo.shareToken.board=ci-board-token \
      --set demo.interactive=true \
      --set demo.loginHint.username=atlas-visitor \
      --set demo.loginHint.password=ci-demo-password \
      --set networkPolicy.ingressControllerConfirmed=true
  else
    skipped_helm=1
    echo "WARNING: helm is not on PATH — the three Helm-rendered configs were NOT checked." >&2
    echo "         The nginx:headers CI job runs in an image that has helm." >&2
  fi

  echo ""
  if [ "$violations" -gt 0 ]; then
    {
      echo "ERROR: $violations nginx hardening parity violation(s)."
      echo "Every deployment path must agree on the SPA security-header baseline and on"
      echo "a fail-closed /admin/. Fixing one path and not its siblings is the exact"
      echo "defect class this gate exists to catch (#2849)."
      echo "Each failing path printed its own provenance block above, beside its violation."
    } >&2
    return 1
  fi
  note "$checked_blocks SPA server block(s) carry X-Frame-Options + nosniff + Referrer-Policy + CSP (and HSTS where TLS terminates)"
  note "$checked_admin /admin/ location(s) are fail-closed (return, or deny all + limit_req)"
  [ "$skipped_helm" -eq 1 ] && note "helm renders SKIPPED (helm not on PATH)"
  echo "OK: all deployment paths agree on the nginx hardening baseline."
  return 0
}

# ── Self-test ────────────────────────────────────────────────────────────────
# A gate nobody has watched fail is indistinguishable from one with a typo in
# its pattern, so every fixture below is checked in BOTH directions.
self_test() {
  local tmp rc=0
  # Placeholder "render" text for the _helm_provenance_verdict fixtures below —
  # the content never matters, only whether it matches across arguments.
  local fixture_render='rendered-A'
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064  # expand $tmp now, not at trap time.
  trap "rm -rf '$tmp'" EXIT

  local good_headers='        add_header X-Frame-Options        "DENY" always;
        add_header X-Content-Type-Options "nosniff" always;
        add_header Referrer-Policy        "strict-origin-when-cross-origin" always;
        add_header Permissions-Policy     "camera=(), microphone=(), geolocation=(), payment=(), usb=()" always;
        add_header Content-Security-Policy "default-src '"'"'self'"'"'; frame-ancestors '"'"'none'"'"'" always;'

  # (D, #4350) The three Cache-Control-bearing locations every SPA server
  # block now needs. $1 is the header-line block to repeat in each —
  # add_header is replace-not-merge per location, so a fixture that gets this
  # right has to look exactly like the real configs do.
  cache_locations() {
    local headers="$1" share_headers
    share_headers="$(sed -E 's/(Referrer-Policy +)"[^"]+"/\1"no-referrer"/' <<<"$headers")"
    # shellcheck disable=SC2016  # $remote_addr-free nginx syntax, not shell.
    printf '    access_log /dev/stdout trueppm_redacted;\n    location ^~ /share/ {\n        try_files /index.html =404;\n        add_header Cache-Control "no-cache" always;\n%s\n    }\n' "$share_headers"
    # shellcheck disable=SC2016  # $uri is nginx syntax, not a shell expansion.
    printf '    location /assets/ {\n        try_files $uri @assets_404;\n        add_header Cache-Control "public, max-age=31536000, immutable" always;\n%s\n    }\n\n    location @assets_404 {\n        add_header Cache-Control "no-store" always;\n%s\n        return 404;\n    }\n\n    location = /index.html {\n        add_header Cache-Control "no-cache" always;\n%s\n    }\n\n    location = /sw.js {\n        add_header Cache-Control "no-cache" always;\n%s\n    }\n\n    location = /manifest.webmanifest {\n        add_header Cache-Control "no-cache" always;\n%s\n    }\n' "$headers" "$headers" "$headers" "$headers" "$headers"
  }

  local hsts_line='        add_header Strict-Transport-Security "max-age=63072000" always;'

  # GOOD: headers present, /admin/ deny+limit_req, plus a redirect-only listener
  # that legitimately carries no headers.
  cat >"$tmp/good.conf" <<CONF
server {
    listen 80;
    access_log /dev/stdout trueppm_redacted;
    location / { return 301 https://\$host\$request_uri; }
}
server {
    listen 443 ssl;
    add_header Strict-Transport-Security "max-age=63072000" always;
$good_headers
$(cache_locations "$(printf '%s\n%s' "$good_headers" "$hsts_line")")
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ {
        allow 127.0.0.1;
        deny all;
        limit_req zone=admin_login burst=2 nodelay;
        proxy_pass http://api:8000;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    }
}
CONF

  # GOOD: /admin/ closed outright, plain HTTP listener needs no HSTS.
  cat >"$tmp/good_404.conf" <<CONF
server {
    listen 8080;
$good_headers
$(cache_locations "$good_headers")
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD 1: the Helm production shape — SPA served with no headers at all.
  cat >"$tmp/bad_noheaders.conf" <<CONF
server {
    listen 8080;
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD 2: the pre-#2569 baked-image shape — /admin/ proxied wide open.
  cat >"$tmp/bad_admin.conf" <<CONF
server {
    listen 8080;
$good_headers
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ {
        proxy_pass http://api:8000;
        proxy_set_header Host \$host;
    }
}
CONF

  # BAD 3: allow/deny present but unthrottled.
  cat >"$tmp/bad_nolimit.conf" <<CONF
server {
    listen 8080;
$good_headers
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ {
        allow 10.0.0.0/8;
        deny all;
        proxy_pass http://api:8000;
    }
}
CONF

  # BAD 4: headers set but without `always` — silently absent on every error page.
  cat >"$tmp/bad_notalways.conf" <<CONF
server {
    listen 8080;
    add_header X-Frame-Options        "DENY" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Content-Security-Policy "default-src 'self'; frame-ancestors 'none'";
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD 5: TLS listener with no HSTS.
  cat >"$tmp/bad_nohsts.conf" <<CONF
server {
    listen 443 ssl;
$good_headers
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD 6: a CSP that omits frame-ancestors.
  cat >"$tmp/bad_csp.conf" <<CONF
server {
    listen 8080;
    add_header X-Frame-Options        "DENY" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Content-Security-Policy "default-src 'self'" always;
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD 8: no Referrer-Policy at all — the pre-#3553 shape on every config.
  cat >"$tmp/bad_noreferrer.conf" <<CONF
server {
    listen 8080;
    add_header X-Frame-Options        "DENY" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Content-Security-Policy "default-src 'self'; frame-ancestors 'none'" always;
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD 9: a Referrer-Policy that still hands the full URL to another origin.
  cat >"$tmp/bad_referrer_value.conf" <<CONF
server {
    listen 8080;
    add_header X-Frame-Options        "DENY" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy        "unsafe-url" always;
    add_header Content-Security-Policy "default-src 'self'; frame-ancestors 'none'" always;
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD 10: `no-referrer-when-downgrade` reads safe and is not — it sends the
  # full URL to every other origin as long as the scheme does not downgrade,
  # which over all-HTTPS traffic means always.
  cat >"$tmp/bad_referrer_downgrade.conf" <<CONF
server {
    listen 8080;
    add_header X-Frame-Options        "DENY" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy        "no-referrer-when-downgrade" always;
    add_header Content-Security-Policy "default-src 'self'; frame-ancestors 'none'" always;
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD 11: Referrer-Policy without `always` — absent on every error page.
  cat >"$tmp/bad_referrer_notalways.conf" <<CONF
server {
    listen 8080;
    add_header X-Frame-Options        "DENY" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy        "no-referrer";
    add_header Content-Security-Policy "default-src 'self'; frame-ancestors 'none'" always;
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # GOOD: `no-referrer` is the tighter of the two acceptable policies.
  local noreferrer_headers='    add_header X-Frame-Options        "DENY" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy        "no-referrer" always;
    add_header Permissions-Policy     "camera=(), microphone=(), geolocation=(), payment=(), usb=()" always;
    add_header Content-Security-Policy "default-src '"'"'self'"'"'; frame-ancestors '"'"'none'"'"'" always;'
  cat >"$tmp/good_noreferrer.conf" <<CONF
server {
    listen 8080;
$noreferrer_headers
$(cache_locations "$noreferrer_headers")
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # ── X-Forwarded-Proto fixtures (E, F — #4426) ──────────────────────────────

  # GOOD: plain-HTTP listener, map defined once, proxies with $forwarded_proto.
  cat >"$tmp/good_xfp.conf" <<CONF
map \$http_x_forwarded_proto \$forwarded_proto {
    default \$scheme;
    ~.      \$http_x_forwarded_proto;
}
server {
    listen 8080;
$good_headers
$(cache_locations "$good_headers")
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
    location /api/ {
        proxy_pass http://api:8000;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$forwarded_proto;
    }
}
CONF

  # GOOD: a TLS-terminating listener setting X-Forwarded-Proto from $scheme is
  # correct (this nginx IS the client-facing edge) and must NOT be flagged.
  cat >"$tmp/good_xfp_tls.conf" <<CONF
server {
    listen 443 ssl;
    add_header Strict-Transport-Security "max-age=63072000" always;
$good_headers
$(cache_locations "$(printf '%s\n%s' "$good_headers" "$hsts_line")")
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
    location /api/ {
        proxy_pass http://api:8000;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
CONF

  # BAD (E): the exact #4426 defect — a plain-HTTP listener overwriting
  # X-Forwarded-Proto with its own (always "http") $scheme.
  cat >"$tmp/bad_xfp_overwrite.conf" <<CONF
server {
    listen 8080;
$good_headers
$(cache_locations "$good_headers")
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
    location /api/ {
        proxy_pass http://api:8000;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
CONF

  # BAD (F): $forwarded_proto is used but the map that defines it is missing —
  # nginx fails to start on an undefined variable.
  cat >"$tmp/bad_xfp_no_map.conf" <<CONF
server {
    listen 8080;
$good_headers
$(cache_locations "$good_headers")
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
    location /api/ {
        proxy_pass http://api:8000;
        proxy_set_header X-Forwarded-Proto \$forwarded_proto;
    }
}
CONF

  # BAD (F): the map is defined twice in the same file — `map` is http-context
  # only, so a second definition is an nginx startup error, not a harmless
  # duplicate.
  cat >"$tmp/bad_xfp_double_map.conf" <<CONF
map \$http_x_forwarded_proto \$forwarded_proto {
    default \$scheme;
    ~.      \$http_x_forwarded_proto;
}
map \$http_x_forwarded_proto \$forwarded_proto {
    default \$scheme;
    ~.      \$http_x_forwarded_proto;
}
server {
    listen 8080;
$good_headers
$(cache_locations "$good_headers")
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
    location /api/ {
        proxy_pass http://api:8000;
        proxy_set_header X-Forwarded-Proto \$forwarded_proto;
    }
}
CONF

  # BAD (#4350): the SPA shell has no `location = /index.html` at all — a
  # browser applies heuristic freshness to a shell with no Cache-Control.
  cat >"$tmp/bad_cache_noindex.conf" <<CONF
server {
    listen 8080;
$good_headers
    location /assets/ {
        try_files \$uri @assets_404;
        add_header Cache-Control "public, max-age=31536000, immutable" always;
$good_headers
    }
    location @assets_404 {
        add_header Cache-Control "no-store" always;
$good_headers
        return 404;
    }
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD (#4350): the pre-fix shape — /assets/ falls back to a bare \`=404\`
  # instead of a named location, so nginx has nowhere to attach \`no-store\`.
  cat >"$tmp/bad_cache_bare404.conf" <<CONF
server {
    listen 8080;
$good_headers
    location /assets/ {
        try_files \$uri =404;
        add_header Cache-Control "public, max-age=31536000, immutable" always;
$good_headers
    }
    location = /index.html {
        add_header Cache-Control "no-cache" always;
$good_headers
    }
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD (#4350): /assets/ sets its own Cache-Control but does not repeat the
  # security headers — the replace-not-merge trap #2849 warns about, caught
  # for the first time at the location that actually introduces one.
  cat >"$tmp/bad_cache_dropped_header.conf" <<CONF
server {
    listen 8080;
$good_headers
    location /assets/ {
        try_files \$uri @assets_404;
        add_header Cache-Control "public, max-age=31536000, immutable" always;
    }
    location @assets_404 {
        add_header Cache-Control "no-store" always;
$good_headers
        return 404;
    }
    location = /index.html {
        add_header Cache-Control "no-cache" always;
$good_headers
    }
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD (#4350): /assets/ caches with the SHELL's policy instead of its own —
  # the value matters, not just the header's presence.
  cat >"$tmp/bad_cache_wrong_value.conf" <<CONF
server {
    listen 8080;
$good_headers
    location /assets/ {
        try_files \$uri @assets_404;
        add_header Cache-Control "no-cache" always;
$good_headers
    }
    location @assets_404 {
        add_header Cache-Control "no-store" always;
$good_headers
        return 404;
    }
    location = /index.html {
        add_header Cache-Control "no-cache" always;
$good_headers
    }
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD (#4350): the named 404 fallback carries the headers but no
  # Cache-Control at all — a CDN is then free to cache the transient miss.
  cat >"$tmp/bad_cache_404_no_store.conf" <<CONF
server {
    listen 8080;
$good_headers
    location /assets/ {
        try_files \$uri @assets_404;
        add_header Cache-Control "public, max-age=31536000, immutable" always;
$good_headers
    }
    location @assets_404 {
$good_headers
        return 404;
    }
    location = /index.html {
        add_header Cache-Control "no-cache" always;
$good_headers
    }
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ { return 404; }
}
CONF

  # BAD (G, #3522): /api/ proxies upstream but forwards no X-Forwarded-Proto.
  cat >"$tmp/bad_xfp_missing.conf" <<CONF
server {
    listen 8080;
$good_headers
    location / { try_files \$uri \$uri/ /index.html; }
    location /api/ {
        proxy_pass http://api:8000;
        proxy_set_header Host \$host;
    }
}
CONF

  # BAD (G, #3522): /api/ forwards X-Forwarded-Proto but not X-Forwarded-For.
  cat >"$tmp/bad_xff_missing.conf" <<CONF
server {
    listen 8080;
$good_headers
    location / { try_files \$uri \$uri/ /index.html; }
    location /api/ {
        proxy_pass http://api:8000;
        proxy_set_header X-Forwarded-Proto \$forwarded_proto;
    }
}
CONF

  # BAD (G, #3522): a permitted /admin/ proxy (allowlisted + throttled, so the
  # fail-closed check passes) that forwards neither forwarding header.
  cat >"$tmp/bad_admin_no_xff.conf" <<CONF
server {
    listen 8080;
$good_headers
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/ {
        allow 127.0.0.1;
        deny all;
        limit_req zone=admin_login burst=2 nodelay;
        proxy_pass http://api:8000;
    }
}
CONF

  # BAD 7: /admin/ proxied with the opening brace on the NEXT line — a common
  # nginx style that must not evade the parser.
  cat >"$tmp/bad_nextline.conf" <<CONF
server {
    listen 8080;
$good_headers
    location / { try_files \$uri \$uri/ /index.html; }
    location /admin/
    {
        proxy_pass http://api:8000;
    }
}
CONF

  probe() {
    local fixture="$1" expect="$2" desc="$3"
    violations=0; checked_blocks=0; checked_admin=0
    local got=0
    check_config "$fixture" "$(cat "$tmp/$fixture")" >/dev/null 2>&1 || true
    [ "$violations" -gt 0 ] && got=1
    if [ "$got" = "$expect" ]; then
      echo "SELF-TEST OK: $desc"
    else
      echo "SELF-TEST FAILED: $desc (expected violation=$expect, got $got)" >&2
      rc=1
    fi
  }

  # (H, #5155) Each defect is one mutation of the accepted good_404 fixture.
  sed 's/location ^~ \/share\/ {/location ^~ \/other\/ {/' "$tmp/good_404.conf" >"$tmp/bad_noshare.conf"
  sed '/location ^~ \/share\//,/}/ s/"no-referrer"/"strict-origin-when-cross-origin"/' \
    "$tmp/good_404.conf" >"$tmp/bad_share_policy.conf"
  sed 's/try_files \/index\.html =404;/try_files $uri \/index.html;/' \
    "$tmp/good_404.conf" >"$tmp/bad_share_redirect.conf"
  sed '/access_log/d' "$tmp/good_404.conf" >"$tmp/bad_share_log.conf"
  # (A, #3851) value, not presence: a grant, a dropped feature, a missing
  # `always`, and a header that survives only inside locations.
  sed 's/camera=()/camera=*/' "$tmp/good_404.conf" >"$tmp/bad_pp_grant.conf"
  sed 's/, usb=()//' "$tmp/good_404.conf" >"$tmp/bad_pp_missing.conf"
  sed 's/\(usb=()"\) always/\1/' "$tmp/good_404.conf" >"$tmp/bad_pp_notalways.conf"
  awk '!done && /^        add_header Permissions-Policy/ { done = 1; next } { print }' \
    "$tmp/good_404.conf" >"$tmp/bad_pp_noserver.conf"
  probe bad_pp_grant.conf       1 "Permissions-Policy granting a feature rejected (#3851)"
  probe bad_pp_missing.conf     1 "Permissions-Policy omitting a feature rejected (#3851)"
  probe bad_pp_notalways.conf   1 "Permissions-Policy without \`always\` rejected (#3851)"
  probe bad_pp_noserver.conf    1 "Permissions-Policy only inside locations rejected (#3851)"
  # (I, #3852)
  local lim='        limit_req zone=trueppm_ws burst=5 nodelay;
        limit_req_status 429;'
  local zones='set_real_ip_from 10.0.0.0/8;
limit_req_zone $binary_remote_addr zone=trueppm_auth:1m rate=1r/s;
limit_req_zone $binary_remote_addr zone=trueppm_ws:1m rate=1r/s;
limit_req_zone $binary_remote_addr zone=trueppm_api:1m rate=1r/s;'
  local apilim="${lim//trueppm_ws/trueppm_api}"
  printf '%s\nserver {\n    location ^~ /api/v1/share/ {\n%s\n        proxy_pass http://api;\n    }\n    location /api/ {\n%s\n        proxy_pass http://api;\n        location ~ %s {\n%s\n            proxy_pass http://api;\n        }\n    }\n    location /ws/ {\n%s\n        proxy_pass http://api;\n    }\n}\n' \
    "$zones" "$apilim" "$apilim" "$AUTH_LOCATION" "${lim//trueppm_ws/trueppm_auth}" "$lim" >"$tmp/good_limits.conf"
  sed '/limit_req zone=trueppm_auth/d' "$tmp/good_limits.conf" >"$tmp/bad_limit_auth.conf"
  sed '/limit_req zone=trueppm_ws/d' "$tmp/good_limits.conf" >"$tmp/bad_limit_ws.conf"
  sed 's/limit_req_status 429/limit_req_status 503/' "$tmp/good_limits.conf" >"$tmp/bad_limit_status.conf"
  sed '/^limit_req_zone/d' "$tmp/good_limits.conf" >"$tmp/bad_limit_zone.conf"
  # Drop the coarse limit from one location at a time: the first occurrence is the
  # share location's, the second /api/'s. The nested auth limit stays in both.
  awk '/limit_req zone=trueppm_api/ && ++n == 1 { next } { print }' \
    "$tmp/good_limits.conf" >"$tmp/bad_limit_share.conf"
  awk '/limit_req zone=trueppm_api/ && ++n == 2 { next } { print }' \
    "$tmp/good_limits.conf" >"$tmp/bad_limit_api.conf"
  # Trust (#3852 audit): the fixtures above declare a trusted proxy.
  sed '/^set_real_ip_from/d' "$tmp/good_limits.conf" >"$tmp/bad_limit_untrusted.conf"
  { echo 'map $remote_addr $trueppm_rl_key { default ""; }'
    sed 's/limit_req_zone \$binary_remote_addr/limit_req_zone $trueppm_rl_key/' "$tmp/bad_limit_untrusted.conf"
  } >"$tmp/good_limit_gated.conf"
  sed '/^map /d' "$tmp/good_limit_gated.conf" >"$tmp/bad_limit_gated_nomap.conf"
  sed '/limit_req/d' "$tmp/bad_limit_untrusted.conf" >"$tmp/good_limit_off.conf"
  sed '/limit_req/d' "$tmp/good_limits.conf" >"$tmp/bad_limit_off_trusted.conf"
  limit_probe() {
    violations=0
    assert_edge_rate_limits "$1" "$(cat "$tmp/$1")" "${4:-}" >/dev/null 2>&1
    local got=0
    [ "$violations" -gt 0 ] && got=1
    if [ "$got" = "$2" ]; then
      echo "SELF-TEST OK: $3"
    else
      echo "SELF-TEST FAILED: $3 (expected violation=$2, got $got)" >&2
      rc=1
    fi
  }
  limit_probe good_limits.conf      0 "rate-limited /api/ auth and /ws/ accepted (#3852)"
  limit_probe bad_limit_auth.conf   1 "unthrottled auth location rejected (#3852)"
  limit_probe bad_limit_ws.conf     1 "unthrottled /ws/ rejected (#3852)"
  limit_probe bad_limit_status.conf 1 "503 refusals rejected (#3852)"
  limit_probe bad_limit_zone.conf   1 "undeclared zone rejected (#3852)"
  limit_probe bad_limit_api.conf    1 "unlimited proxying /api/ rejected even with a limited nested location (#3852)"
  limit_probe bad_limit_share.conf  1 "unlimited proxying share location rejected (#3852)"
  limit_probe bad_limit_untrusted.conf 1 "peer-keyed zone with no trusted proxy rejected (#3852)"
  limit_probe bad_limit_untrusted.conf 0 "peer-keyed zone on a directly exposed config accepted (#3852)" direct
  limit_probe good_limit_gated.conf    0 "zone keyed on the gated \$trueppm_rl_key accepted (#3852)"
  limit_probe bad_limit_gated_nomap.conf 1 "\$trueppm_rl_key with no map rejected (#3852)"
  limit_probe good_limit_off.conf      0 "no edge limits where nginx cannot see the client accepted (#3852)"
  limit_probe bad_limit_off_trusted.conf 1 "no edge limits despite a trusted proxy rejected (#3852)"
  limit_probe good_limit_off.conf      1 "no edge limits on a directly exposed config rejected (#3852)" direct

  probe bad_noshare.conf        1 "SPA with no /share/ location rejected (#5155)"
  probe bad_share_policy.conf   1 "/share/ with the site-wide Referrer-Policy rejected (#5155)"
  probe bad_share_redirect.conf 1 "/share/ falling back by internal redirect rejected (#5155)"
  probe bad_share_log.conf      1 "listener without redacted access logging rejected (#5155)"

  probe good.conf          0 "hardened config with a redirect-only listener accepted"
  probe good_404.conf      0 "plain-HTTP config with /admin/ closed accepted"
  probe bad_noheaders.conf 1 "SPA served with no security headers rejected"
  probe bad_admin.conf     1 "wide-open /admin/ proxy rejected"
  probe bad_nolimit.conf   1 "unthrottled /admin/ proxy rejected"
  probe bad_notalways.conf 1 "CSP without \`always\` rejected"
  probe bad_nohsts.conf    1 "TLS listener without HSTS rejected"
  probe bad_csp.conf       1 "CSP without frame-ancestors rejected"
  probe bad_nextline.conf  1 "brace-on-next-line /admin/ proxy rejected"
  probe bad_cache_noindex.conf        1 "SPA shell with no \`location = /index.html\` rejected (#4350)"
  probe bad_cache_bare404.conf        1 "\`/assets/\` falling back to a bare \`=404\` rejected (#4350)"
  probe bad_cache_dropped_header.conf 1 "\`/assets/\` dropping the security headers when it adds Cache-Control rejected (#4350)"
  probe bad_cache_wrong_value.conf    1 "\`/assets/\` cached with the shell's no-cache policy instead of immutable rejected (#4350)"
  probe bad_cache_404_no_store.conf   1 "named 404 fallback with no Cache-Control at all rejected (#4350)"
  probe good_noreferrer.conf        0 "Referrer-Policy: no-referrer accepted"
  probe bad_noreferrer.conf         1 "SPA served with no Referrer-Policy rejected"
  probe good_xfp.conf          0 "plain-HTTP listener proxying with \$forwarded_proto + its map accepted (#4426)"
  probe good_xfp_tls.conf      0 "TLS-terminating listener setting X-Forwarded-Proto from \$scheme accepted (#4426)"
  probe bad_xfp_overwrite.conf 1 "plain-HTTP listener overwriting X-Forwarded-Proto with \$scheme rejected — the #4426 defect (#3191 finding #4)"
  probe bad_xfp_no_map.conf    1 "\$forwarded_proto used with no map definition rejected (#4426)"
  probe bad_xfp_double_map.conf 1 "\$forwarded_proto map defined twice in one file rejected — nginx map is http-context only (#4426)"
  probe bad_xfp_missing.conf   1 "location /api/ proxying with no X-Forwarded-Proto rejected — the #3522 defect"
  probe bad_xff_missing.conf   1 "location /api/ forwarding X-Forwarded-Proto but no X-Forwarded-For rejected (#3522)"
  probe bad_admin_no_xff.conf  1 "permitted /admin/ proxy forwarding neither X-Forwarded-* header rejected (#3522)"
  probe bad_referrer_value.conf     1 "Referrer-Policy: unsafe-url rejected"
  probe bad_referrer_downgrade.conf 1 "Referrer-Policy: no-referrer-when-downgrade rejected"
  probe bad_referrer_notalways.conf 1 "Referrer-Policy without \`always\` rejected"

  # LARGE fixtures: server blocks padded past the 64 KiB pipe buffer, which makes
  # the pre-#3758 SIGPIPE race deterministic instead of load-dependent. Under the
  # old `printf "$body" | grep -q` form grep matched and exited, the still-writing
  # printf took SIGPIPE, and pipefail turned a PRESENT line into a failed match.
  # That cuts both ways, so both directions are pinned: the `try_files … || continue`
  # guard misfired first and silently skipped the whole block — a false GREEN
  # that the BAD fixture catches — while on a normal-size config the header
  # assertions lost the same race and reded CI.
  large_conf() {
    # shellcheck disable=SC2016  # $uri is nginx syntax, not a shell expansion.
    printf 'server {\n    listen 8080;\n%s\n%s\n    location / { try_files $uri $uri/ /index.html; }\n    location /admin/ { return 404; }\n' "$1" "$(cache_locations "$1")"
    local pad
    for ((pad = 0; pad < 4000; pad++)); do
      printf '    # padding line %05d, long enough to overflow a pipe buffer\n' "$pad"
    done
    printf '}\n'
  }
  large_conf "$good_headers" >"$tmp/good_large.conf"
  large_conf "$(grep -v 'X-Content-Type-Options' <<<"$good_headers")" >"$tmp/bad_large.conf"
  probe good_large.conf 0 "correct config larger than a pipe buffer accepted (SIGPIPE false red, #3758)"
  probe bad_large.conf  1 "config larger than a pipe buffer missing nosniff rejected (SIGPIPE false green, #3758)"

  # The SIGPIPE class itself (#3758) is no longer scanned here. A three-file list
  # is how release.sh stayed outside the guard (#3942); scripts/check-sigpipe-readers.sh
  # now walks every shell script under scripts/, this one included.

  # The provenance verdict. It only ever runs on a failure path, so it is
  # precisely the code a typo can hide in indefinitely — the same reason every
  # fixture above is checked in both directions.
  verdict_probe() {
    local desc="$1" want="$2" got
    shift 2
    got="$(_helm_provenance_verdict "$@")"
    if grep -q "$want" <<<"$got"; then
      echo "SELF-TEST OK: $desc"
    else
      echo "SELF-TEST FAILED: $desc (expected /$want/, got: $got)" >&2
      rc=1
    fi
  }

  verdict_probe "a checked render that differs from its re-renders says RETRY THE JOB" \
    "RETRY THE JOB" "$fixture_render" "$fixture_render" "rendered-STALE"
  verdict_probe "a checked render identical to its re-renders clears the render" \
    "the render is not the cause" "$fixture_render" "$fixture_render" "$fixture_render"
  verdict_probe "an empty checked render is still compared, not ignored" \
    "DIFFERS" "$fixture_render" "$fixture_render" ""
  if grep -q "RETRY THE JOB" <<<"$(_helm_provenance_verdict $fixture_render $fixture_render $fixture_render)"; then
    echo "SELF-TEST FAILED: a deterministic render identical to the checked one must not say RETRY THE JOB" >&2
    rc=1
  else
    echo "SELF-TEST OK: a deterministic checked render is not called an environment fault"
  fi

  verdict_probe "two disagreeing renders are called an environment fault" \
    "NOT REPRODUCIBLE" "$fixture_render" "rendered-B"
  verdict_probe "a disagreeing render says RETRY THE JOB" \
    "RETRY THE JOB" "$fixture_render" "rendered-B"
  verdict_probe "two agreeing renders are NOT called an environment fault" \
    "reproducible (2 identical renders)" "$fixture_render" "$fixture_render"
  verdict_probe "an empty render is reported as helm failing outright" \
    "produced NOTHING" "" ""

  # (#3331) The file-read provenance, through check_file in a throwaway repo:
  # committed bytes, a checkout owned by another uid (possible in CI), a
  # tampered checkout, and a tree git cannot read. No helm dump may appear under
  # a file violation.
  provenance_probe() {
    local dir="$1" want="$2" desc="$3" got
    got="$(cd "$dir" && violations=0 && check_file "fixture" "nginx.conf" 2>&1)" || true
    if grep -q "$want" <<<"$got" && ! grep -q "render provenance\|re-render " <<<"$got"; then
      echo "SELF-TEST OK: $desc"
    else
      echo "SELF-TEST FAILED: $desc (expected /$want/ and no helm dump, got: $got)" >&2
      rc=1
    fi
  }
  # Word-splitting is the point: one variable name per word. A hook
  # exports GIT_DIR, which would point these git commands at the real repo.
  # shellcheck disable=SC2046
  unset $(git rev-parse --local-env-vars)
  mkdir "$tmp/repo" "$tmp/norepo"
  cp "$tmp/bad_noheaders.conf" "$tmp/repo/nginx.conf"
  cp "$tmp/bad_noheaders.conf" "$tmp/norepo/nginx.conf"
  git -C "$tmp/repo" init -q
  git -C "$tmp/repo" add nginx.conf
  git -C "$tmp/repo" -c user.name=t -c user.email=t@example.invalid \
    -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -qm fixture
  provenance_probe "$tmp/repo" "gate read the committed bytes" \
    "a violation in a committed file says the bytes are committed"
  # Empty git config: a developer's own safe.directory would hide the refusal.
  # The first check proves git refuses this tree, so the probe is not vacuous.
  if (
    export GIT_TEST_ASSUME_DIFFERENT_OWNER=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
    git -C "$tmp/repo" cat-file -e HEAD:nginx.conf 2>/dev/null
  ); then
    echo "SELF-TEST FAILED: git did not refuse the different-owner fixture, so the next case proves nothing" >&2
    rc=1
  fi
  GIT_TEST_ASSUME_DIFFERENT_OWNER=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    provenance_probe "$tmp/repo" "gate read the committed bytes" \
    "a checkout owned by another uid is still compared with HEAD"
  echo '# tampered' >>"$tmp/repo/nginx.conf"
  provenance_probe "$tmp/repo" "STALE OR MODIFIED CHECKOUT" \
    "a tampered file is named a stale checkout"
  GIT_CEILING_DIRECTORIES="$tmp" provenance_probe "$tmp/norepo" "nothing was compared" \
    "a tree git cannot read is not called stale"
  GIT_CEILING_DIRECTORIES="$tmp" provenance_probe "$tmp/norepo" "not a git repository" \
    "a tree git cannot read prints git's own reason"

  return $rc
}

main() {
  if [ "${1:-}" = "--self-test" ]; then
    self_test
    return $?
  fi
  run_check
}

main "$@"
