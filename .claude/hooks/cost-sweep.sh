#!/bin/bash
# SessionStart / SessionEnd: start the cost-record sweep DETACHED (#5352, ported from macrodream/blueprint#500).
#
# `post-mr-cost.py --sweep` posts record 1 (## Cost of this MR) on this project's MRs that the
# PostToolUse hook missed, when the creating session's transcript is on this machine. This hook
# never waits for it: the launcher runs in the background with stdin and stdout closed, so Claude
# Code's pipe sees EOF at once, and the launcher itself skips when this project was swept in the last
# 15 minutes, then starts the sweep in its own session with a hard timeout ($COST_SWEEP_TIMEOUT,
# default 300 s) that kills it and any hanging glab. Its lines land in <git common dir>/mr-cost-hook.log,
# stamped `sweep`. The hook payload on stdin is not read. Opt out with `scripts/cost-ledger off --local`;
# docs/harness/cost-ledger.md.
root="${CLAUDE_PROJECT_DIR:-}"
[[ -n "$root" && -f "$root/scripts/post-mr-cost.py" ]] || exit 0
# post-mr-cost.py needs Python 3.11+; an older python3 (macOS /usr/bin/python3 is 3.9) would only fail
# to import it in the background. The PostToolUse hook already says so loudly; here, skip quietly.
python3 -c 'import sys; sys.exit(sys.version_info < (3, 11))' 2>/dev/null || exit 0
nohup python3 "$root/scripts/post-mr-cost.py" --sweep --background </dev/null >/dev/null 2>&1 &
exit 0
