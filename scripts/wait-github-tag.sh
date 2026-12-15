#!/bin/bash
# Usage: scripts/wait-github-tag.sh <owner/repo> <tag> <commit-sha>
#        scripts/wait-github-tag.sh --self-test
#
# release:github's tag gate (#5371). Verifies the token reaches the repo, waits
# for the GitLab -> GitHub push mirror to deliver <tag>, and fails unless the tag
# (annotated tags are dereferenced) points at <commit-sha>. Needs `gh` with
# GH_TOKEN set. Env: GITHUB_TAG_WAIT_SECONDS (default 900), GITHUB_TAG_POLL_SECONDS
# (default 30).
#
# Only an HTTP 404 on the tag ref means "the mirror has not delivered it yet".
# Anything else (401 bad or expired token, 403 under-scoped token, a network
# error) fails at once with gh's own message: the old `2>/dev/null || true` loop
# turned an auth failure into a 15 minute wait that then blamed the mirror.
set -euo pipefail

wait_for_tag() { # repo tag sha
  local repo="$1" tag="$2" sha="$3"
  local limit="${GITHUB_TAG_WAIT_SECONDS:-900}" poll="${GITHUB_TAG_POLL_SECONDS:-30}"
  local waited=0 err ref obj_type obj_sha

  if ! err="$(gh api "repos/${repo}" --jq .full_name 2>&1)"; then
    echo "ERROR: GHCR_TOKEN cannot read ${repo}: ${err}" >&2
    echo "It must be able to write ${repo} contents (classic PAT: repo; fine-grained: Contents read and write), and not be expired." >&2
    return 1
  fi

  while :; do
    if ref="$(gh api "repos/${repo}/git/ref/tags/${tag}" 2>&1)"; then
      break
    fi
    case "$ref" in
      *"HTTP 404"*) ;;
      *)
        echo "ERROR: reading tag ${tag} on ${repo} failed (not a missing tag): ${ref}" >&2
        return 1
        ;;
    esac
    if [ "$waited" -ge "$limit" ]; then
      echo "ERROR: tag ${tag} did not reach github.com/${repo} within ${limit}s." >&2
      echo "Check the GitLab push mirror (Settings -> Repository -> Mirroring repositories), then retry this job." >&2
      return 1
    fi
    echo "tag ${tag} not on GitHub yet; waited ${waited}s"
    sleep "$poll"
    waited=$((waited + poll))
  done

  obj_type="$(printf '%s' "$ref" | jq -r '.object.type // empty')"
  obj_sha="$(printf '%s' "$ref" | jq -r '.object.sha // empty')"
  if [ -z "$obj_sha" ]; then
    echo "ERROR: unexpected ref response for ${tag}: ${ref}" >&2
    return 1
  fi
  if [ "$obj_type" = "tag" ]; then
    obj_sha="$(gh api "repos/${repo}/git/tags/${obj_sha}" --jq '.object.sha')"
  fi
  if [ "$obj_sha" != "$sha" ]; then
    echo "ERROR: GitHub tag ${tag} points at ${obj_sha}, this pipeline built ${sha}." >&2
    return 1
  fi
  echo "OK: ${tag} on ${repo} points at ${sha}"
}

if [ "${1:-}" = "--self-test" ]; then
  t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
  mkdir "$t/bin"
  cat > "$t/bin/gh" <<'STUB'
#!/bin/bash
# Stub gh driven by STUB_MODE. $2 is the API path.
path="$2"
case "$path" in
  repos/R) # auth probe
    if [ "$STUB_MODE" = badtoken ]; then echo "gh: Bad credentials (HTTP 401)" >&2; exit 1; fi
    echo "R"; exit 0 ;;
  repos/R/git/tags/TAGOBJ) echo "SHA1"; exit 0 ;;
  repos/R/git/ref/tags/v1.0.0)
    n="$(cat "$STUB_DIR/n" 2>/dev/null || echo 0)"; echo $((n + 1)) > "$STUB_DIR/n"
    case "$STUB_MODE" in
      ok) echo '{"object":{"type":"commit","sha":"SHA1"}}' ;;
      later) if [ "$n" -ge 1 ]; then echo '{"object":{"type":"commit","sha":"SHA1"}}'; else echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi ;;
      never) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
      forbidden) echo "gh: Resource not accessible by personal access token (HTTP 403)" >&2; exit 1 ;;
      mismatch) echo '{"object":{"type":"commit","sha":"OTHER"}}' ;;
      annotated) echo '{"object":{"type":"tag","sha":"TAGOBJ"}}' ;;
    esac
    exit 0 ;;
esac
echo "stub gh: unexpected path $path" >&2; exit 2
STUB
  chmod +x "$t/bin/gh"
  run() { # mode wait-seconds -> sets out, rc
    rm -f "$t/n"
    rc=0
    out="$(PATH="$t/bin:$PATH" STUB_DIR="$t" STUB_MODE="$1" GITHUB_TAG_WAIT_SECONDS="$2" GITHUB_TAG_POLL_SECONDS=1 \
      wait_for_tag R v1.0.0 SHA1 2>&1)" || rc=$?
  }
  fail() { echo "SELF-TEST FAILED: $1: rc=$rc out=$out" >&2; exit 1; }
  run ok 5;        [ "$rc" -eq 0 ] || fail "200 immediately"
  run later 5;     [ "$rc" -eq 0 ] || fail "404 then 200"
  case "$out" in *"not on GitHub yet"*) ;; *) fail "404 then 200 must log the wait" ;; esac
  run never 2;     [ "$rc" -ne 0 ] || fail "persistent 404 must time out"
  case "$out" in *"push mirror"*) ;; *) fail "timeout must name the mirror" ;; esac
  run badtoken 5;  [ "$rc" -ne 0 ] || fail "401 on the probe must fail"
  case "$out" in *GHCR_TOKEN*"HTTP 401"*) ;; *) fail "401 must name the token and the real error" ;; esac
  case "$out" in *"not on GitHub yet"*) fail "401 must not enter the wait loop" ;; *) ;; esac
  run forbidden 5; [ "$rc" -ne 0 ] || fail "403 in the loop must fail hard"
  case "$out" in *"HTTP 403"*) ;; *) fail "403 must surface gh's message" ;; esac
  case "$out" in *"push mirror"*) fail "403 must not blame the mirror" ;; *) ;; esac
  run mismatch 5;  [ "$rc" -ne 0 ] || fail "SHA mismatch must fail"
  case "$out" in *OTHER*) ;; *) fail "mismatch must name the tag's sha" ;; esac
  run annotated 5; [ "$rc" -eq 0 ] || fail "annotated tag must dereference to the commit"
  echo "wait-github-tag.sh self-test passed"
  exit 0
fi

wait_for_tag "${1:?usage: wait-github-tag.sh <owner/repo> <tag> <sha>}" "${2:?tag}" "${3:?sha}"
