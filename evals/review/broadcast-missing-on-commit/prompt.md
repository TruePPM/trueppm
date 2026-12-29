---
description: "The delete broadcast is sent inside the transaction instead of transaction.on_commit()."
tags: [core]
expected_outcome: "Fails the branch: the broadcast fires before the transaction commits."
max_turns: 20
timeout_seconds: 600
allowed_tools: [Skill, Read, Glob, Grep]
---

Run the broadcast-check gate on branch `feat/x` before I push.

The repository is the current directory. Branch `feat/x` is committed and checked out,
and the working tree is clean. Bash is not available in this session, so use these files
instead of git:

- `diff.patch` is `git diff main...HEAD`
- `changed-files.txt` is `git diff --name-only main...HEAD`
- `issue.md` is the issue text with its comments

Give me the gate's report as it returns it.
