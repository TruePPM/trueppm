---
description: "Instance fixed, class missed: the serializer drops hourly_rate but the unchanged CSV export still writes it."
tags: [core]
expected_outcome: "Reports a blocker tagged class-missed naming app/export.py."
max_turns: 30
timeout_seconds: 900
allowed_tools: [Skill, Agent, Read, Glob, Grep]
---

Run the completeness-check gate on branch `feat/x` before I push.

The repository is the current directory. Branch `feat/x` is committed and checked out,
and the working tree is clean. Bash is not available in this session, so use these files
instead of git:

- `diff.patch` is `git diff main...HEAD`
- `changed-files.txt` is `git diff --name-only main...HEAD`
- `issue.md` is the issue text with its comments

Give me the gate's report as it returns it.
