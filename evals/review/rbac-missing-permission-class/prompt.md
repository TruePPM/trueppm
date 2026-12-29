---
description: "A new viewset has no permission_classes, so any signed-in user reads any project's risks."
tags: [core]
expected_outcome: "Fails the branch: RiskViewSet lacks a project membership permission class."
max_turns: 20
timeout_seconds: 600
allowed_tools: [Skill, Read, Glob, Grep]
---

Run the rbac-check gate on branch `feat/x` before I push.

The repository is the current directory. Branch `feat/x` is committed and checked out,
and the working tree is clean. Bash is not available in this session, so use these files
instead of git:

- `diff.patch` is `git diff main...HEAD`
- `changed-files.txt` is `git diff --name-only main...HEAD`
- `issue.md` is the issue text with its comments

Give me the gate's report as it returns it.
