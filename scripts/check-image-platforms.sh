#!/bin/bash
# Usage: scripts/check-image-platforms.sh <repository> <tag>   e.g. ghcr.io/trueppm/api 0.5.0
#        scripts/check-image-platforms.sh --json <manifest.json> <label>
#        scripts/check-image-platforms.sh --self-test
#
# Fails unless the image index lists BOTH linux/amd64 and linux/arm64.
# `unknown/unknown` entries (BuildKit attestations) are ignored. release:github
# runs it before creating a GitHub Release whose notes promise a multi-arch
# image, because the arm64 leg builds on a separate Apple Silicon runner and a
# manifest assembled from one platform would otherwise pass every other check
# (#5371). GHCR images are public: the registry token is anonymous.
set -euo pipefail

check_json() { # file label
  local f="$1" label="$2" missing="" arch
  jq -e '(.manifests | type) == "array"' "$f" >/dev/null 2>&1 \
    || { echo "FAIL: ${label} is not an image index (no .manifests array)" >&2; return 1; }
  for arch in amd64 arm64; do
    jq -e --arg a "$arch" \
      '[.manifests[] | select(.platform.os == "linux" and .platform.architecture == $a)] | length > 0' \
      "$f" >/dev/null || missing="${missing} linux/${arch}"
  done
  if [ -n "$missing" ]; then
    echo "FAIL: ${label} is missing:${missing}" >&2
    return 1
  fi
  echo "OK: ${label} lists linux/amd64 and linux/arm64"
}

if [ "${1:-}" = "--self-test" ]; then
  t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
  mk() { # file archs...
    f="$1"; shift
    {
      printf '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":['
      sep=""
      for a in "$@"; do
        os=linux; [ "$a" = unknown ] && os=unknown
        printf '%s{"digest":"sha256:%s","platform":{"os":"%s","architecture":"%s"}}' "$sep" "$a" "$os" "$a"
        sep=","
      done
      printf ']}\n'
    } > "$f"
  }
  mk "$t/both" amd64 arm64 unknown unknown
  mk "$t/noarm" amd64 unknown
  mk "$t/noamd" arm64 unknown
  mk "$t/onlyunknown" unknown
  printf '{"schemaVersion":2,"config":{}}\n' > "$t/single"
  check_json "$t/both" both >/dev/null || { echo "SELF-TEST FAILED: both archs should pass" >&2; exit 1; }
  for c in noarm noamd onlyunknown single; do
    if check_json "$t/$c" "$c" >/dev/null 2>&1; then
      echo "SELF-TEST FAILED: $c should fail" >&2; exit 1
    fi
  done
  msg="$(check_json "$t/noarm" noarm 2>&1 || true)"
  case "$msg" in *linux/arm64*) ;; *) echo "SELF-TEST FAILED: noarm message: $msg" >&2; exit 1 ;; esac
  # Fail-closed registry paths, driven through a curl shim on PATH.
  mkdir "$t/bin"
  printf '#!/bin/sh\nexit 22\n' > "$t/bin/curl"
  printf '#!/bin/sh\necho "{}"\n' > "$t/bin/curl-empty"
  chmod +x "$t/bin/curl" "$t/bin/curl-empty"
  rc=0; out="$(PATH="$t/bin:$PATH" bash "$0" ghcr.io/o/n 1 2>&1)" || rc=$?
  [ "$rc" -ne 0 ] || { echo "SELF-TEST FAILED: curl -f failure (exit 22) must fail: $out" >&2; exit 1; }
  case "$out" in *OK:*) echo "SELF-TEST FAILED: curl failure printed a pass: $out" >&2; exit 1 ;; *) ;; esac
  mkdir "$t/bin2"; cp "$t/bin/curl-empty" "$t/bin2/curl"
  rc=0; out="$(PATH="$t/bin2:$PATH" bash "$0" ghcr.io/o/n 1 2>&1)" || rc=$?
  [ "$rc" -ne 0 ] || { echo "SELF-TEST FAILED: empty token must fail: $out" >&2; exit 1; }
  case "$out" in *"no anonymous pull token"*) ;; *) echo "SELF-TEST FAILED: empty token message: $out" >&2; exit 1 ;; esac
  case "$out" in *OK:*) echo "SELF-TEST FAILED: empty token printed a pass: $out" >&2; exit 1 ;; *) ;; esac
  echo "check-image-platforms.sh self-test passed"
  exit 0
fi

if [ "${1:-}" = "--json" ]; then
  check_json "${2:?manifest file}" "${3:-image}"
  exit $?
fi

repo="${1:?usage: check-image-platforms.sh <registry/owner/name> <tag>}"
tag="${2:?usage: check-image-platforms.sh <registry/owner/name> <tag>}"
host="${repo%%/*}"
path="${repo#*/}"
tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
token="$(curl -fsS "https://${host}/token?service=${host}&scope=repository:${path}:pull" | jq -r '.token')"
[ -n "$token" ] && [ "$token" != null ] || { echo "FAIL: no anonymous pull token from ${host} for ${path}" >&2; exit 1; }
curl -fsS -H "Authorization: Bearer ${token}" \
  -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
  "https://${host}/v2/${path}/manifests/${tag}" -o "$tmp" \
  || { echo "FAIL: cannot read ${repo}:${tag} manifest" >&2; exit 1; }
check_json "$tmp" "${repo}:${tag}"
