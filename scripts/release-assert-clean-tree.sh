#!/usr/bin/env bash
# Exit non-zero, naming the files, if a tracked file is modified or staged-but-
# uncommitted. release.sh runs this right after the release commit and before
# any tag: a file the script bumps but its `git add` list misses would otherwise
# leave the tag disagreeing with the working tree (#5332). Untracked files are
# ignored: a scratch file is not a bump.
set -euo pipefail
dirty="$(git status --porcelain --untracked-files=no)"
if [ -n "$dirty" ]; then
  echo "error: working tree is dirty after the release commit; these tracked files were changed but not committed:" >&2
  echo "$dirty" >&2
  echo "A bumped file is missing from the git add list in scripts/release.sh. Stage or revert the files above deliberately, then re-run. No tag was created." >&2
  exit 1
fi
