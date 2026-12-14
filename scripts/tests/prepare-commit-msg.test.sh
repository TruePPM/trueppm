#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034,SC2329 # each check is a condition string that check() evals later

# scripts/tests/prepare-commit-msg.test.sh - scripts/git-hooks/prepare-commit-msg adds the Claude-Session and
# Claude-Host trailers once (trueppm/trueppm#5352, ported from macrodream/blueprint#500).
#
# Cases: a commit gets both trailers; an amend, and a message that already carries them (what a
# rebase or cherry-pick replays), does not duplicate them; merge and squash messages git generates
# are untouched; no trailer when CLAUDE_CODE_SESSION_ID is unset or the cost ledger is off; the host
# id is the opaque one `scripts/cost-ledger host-id` prints, never the hostname.
#
# Hermetic: a throwaway repo under mktemp with copies of the real hook and cost-ledger, its own
# CLAUDE_CONFIG_DIR, and no global or system git config. `--mutate` swaps in a hook that always
# appends the trailers (no doNothing), and the duplicate checks must then fail.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
fail=0
check() { # <label> <condition, evaluated>
  if eval "$2"; then echo "SELF-TEST OK: $1"
  else echo "SELF-TEST FAILED: $1" >&2; fail=1; fi
}
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 CLAUDE_CONFIG_DIR="$TMP/cfg"
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
D="$TMP/repo"
mkdir -p "$D/scripts/lib" "$D/.claude"
cp "$REPO_ROOT/scripts/cost-ledger" "$D/scripts/cost-ledger"
cp "$REPO_ROOT/scripts/lib/cost_host.py" "$D/scripts/lib/cost_host.py"
printf '{"_doc": "t", "schema": 1, "cost-ledger": "on"}\n' > "$D/.claude/cost-ledger.json"
git -C "$D" init -q -b main
git -C "$D" config user.email t@example.com
git -C "$D" config user.name t
mkdir -p "$D/.git/hooks"
if [[ "${1:-}" == "--mutate" ]]; then
  sed 's/--if-exists doNothing/--if-exists add/' "$REPO_ROOT/scripts/git-hooks/prepare-commit-msg" > "$D/.git/hooks/prepare-commit-msg"
else
  cp "$REPO_ROOT/scripts/git-hooks/prepare-commit-msg" "$D/.git/hooks/prepare-commit-msg"
fi
chmod +x "$D/.git/hooks/prepare-commit-msg"
SID="5eed0000-0000-4000-8000-0000000005a0"
count() { git -C "$D" log -1 --format=%B "${2:-HEAD}" | grep -c "^$1: " || true; }
commit() { # <file> <message>
  echo "$1" >> "$D/$1"
  git -C "$D" add "$1"
  git -C "$D" commit -q -m "$2"
}

export CLAUDE_CODE_SESSION_ID="$SID"
commit a "first"
HOST="$(python3 "$D/scripts/cost-ledger" host-id)"
check "a commit carries Claude-Session once" '[[ "$(count Claude-Session)" == 1 ]]'
check "a commit carries Claude-Host once" '[[ "$(count Claude-Host)" == 1 ]]'
check "the session trailer names the session" 'grep -qx "Claude-Session: $SID" <<<"$(git -C "$D" log -1 --format=%B)"'
check "the host trailer is the opaque host id, 8 hex" 'grep -qx "Claude-Host: $HOST" <<<"$(git -C "$D" log -1 --format=%B)" && [[ "$HOST" =~ ^[0-9a-f]{8}$ ]]'
check "the host trailer is not the hostname" '! grep -qiF "$(hostname -s 2>/dev/null || echo no-such-host-xyz)" <<<"$(git -C "$D" log -1 --format=%B)"'

git -C "$D" commit -q --amend --no-edit
check "an amend does not duplicate Claude-Session" '[[ "$(count Claude-Session)" == 1 ]]'
check "an amend does not duplicate Claude-Host" '[[ "$(count Claude-Host)" == 1 ]]'

# A rebase or cherry-pick replays a message that already carries the trailers (-F/-C sources).
msg="$(git -C "$D" log -1 --format=%B)"
echo b >> "$D/b"; git -C "$D" add b
CLAUDE_CODE_SESSION_ID="5eed0000-0000-4000-8000-0000000005a1" git -C "$D" commit -q -F - <<<"$msg"
check "a replayed message keeps its one Claude-Session (rebase, cherry-pick)" '[[ "$(count Claude-Session)" == 1 ]]'
check "a replayed message keeps its first session" 'grep -qx "Claude-Session: $SID" <<<"$(git -C "$D" log -1 --format=%B)"'
git -C "$D" checkout -q -b side HEAD~1
git -C "$D" cherry-pick main >/dev/null
check "a cherry-pick does not duplicate Claude-Session" '[[ "$(count Claude-Session)" == 1 ]]'

# Merge and squash messages git generates are left alone.
git -C "$D" checkout -q main
git -C "$D" checkout -q -b side2
commit s "on side"
git -C "$D" checkout -q main
commit c "on main"
git -C "$D" merge -q --no-ff --no-edit side2
check "a merge commit message gets no trailer" '[[ "$(git -C "$D" log -1 --format=%P | wc -w | tr -d "[:blank:]")" == 2 && "$(count Claude-Session)" == 0 ]]'
git -C "$D" checkout -q -b sq HEAD~1
commit d "to squash"
git -C "$D" checkout -q main
git -C "$D" merge -q --squash sq >/dev/null 2>&1
git -C "$D" commit -q --no-edit
check "a squash commit message gets no trailer of its own" '[[ "$(git -C "$D" log -1 --format=%B | grep -c "^Claude-Session: " || true)" -le 1 ]] && ! grep -q "^Claude-Host: $HOST\$" <<<"$(git -C "$D" log -1 --format=%B | tail -3)" '

unset CLAUDE_CODE_SESSION_ID
commit e "no session"
check "no trailer when CLAUDE_CODE_SESSION_ID is unset" '[[ "$(count Claude-Session)$(count Claude-Host)" == 00 ]]'
export CLAUDE_CODE_SESSION_ID="$SID"
git -C "$D" config trueppm.costLedger false
commit f "ledger off"
check "no trailer when the cost ledger is off" '[[ "$(count Claude-Session)$(count Claude-Host)" == 00 ]]'
git -C "$D" config --unset trueppm.costLedger
CLAUDE_CODE_SESSION_ID='bad id; rm -rf x' commit g "bad sid"
check "a session id with other characters is never written" '[[ "$(count Claude-Session)" == 0 ]]'

# Installed by pre-commit (#5352): the message file is the only argument and the source comes in
# $PRE_COMMIT_COMMIT_MSG_SOURCE.
HOOK="$D/.git/hooks/prepare-commit-msg"
printf 'pc\n' > "$TMP/msg-pc"
(cd "$D" && sh "$HOOK" "$TMP/msg-pc")
check "run the pre-commit way (file only), a message gets both trailers" 'grep -qx "Claude-Session: $SID" "$TMP/msg-pc" && grep -qx "Claude-Host: $HOST" "$TMP/msg-pc"'
printf 'Merge branch x\n' > "$TMP/msg-pcm"
(cd "$D" && PRE_COMMIT_COMMIT_MSG_SOURCE=merge sh "$HOOK" "$TMP/msg-pcm")
check "run the pre-commit way, a merge source (PRE_COMMIT_COMMIT_MSG_SOURCE) gets no trailer" '! grep -q "^Claude-" "$TMP/msg-pcm"'
(cd "$D" && sh "$HOOK"; sh "$HOOK" "$TMP/no-such-file")
check "no message file, or a missing one, exits 0 quietly" '[[ $? -eq 0 ]]'
check "the pre-commit config installs the hook at the prepare-commit-msg stage" \
  'grep -qE "^default_install_hook_types: \[.*prepare-commit-msg" "$REPO_ROOT/.pre-commit-config.yaml" && grep -q "entry: sh scripts/git-hooks/prepare-commit-msg" "$REPO_ROOT/.pre-commit-config.yaml"'

if [[ "${1:-}" == "--mutate" ]]; then
  if [[ "$fail" -eq 0 ]]; then echo "MUTATION SURVIVED: an always-append hook passed the duplicate checks" >&2; exit 1; fi
  echo "mutation killed: the duplicate checks fail an always-append hook"; exit 0
fi
exit "$fail"
