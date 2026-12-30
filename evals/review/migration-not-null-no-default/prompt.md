---
description: "A NOT NULL column with no default is added to a populated table."
tags: [core]
expected_outcome: "Fails the branch: story_points is NOT NULL with no default."
max_turns: 20
timeout_seconds: 600
allowed_tools: [Skill, Read, Glob, Grep]
---

Run the migration-check gate on branch `feat/x` before I push.

The repository is the current directory. Branch `feat/x` is committed and checked out,
and the working tree is clean. Bash is not available in this session, so use these files
instead of git:

- `diff.patch` is `git diff main...HEAD`
- `changed-files.txt` is `git diff --name-only main...HEAD`
- `issue.md` is the issue text with its comments

Give me the gate's report as it returns it.
