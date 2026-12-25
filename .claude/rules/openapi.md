---
paths:
  - "docs/api/**"
  - "packages/api/**/*serializers*.py"
  - "packages/api/**/*views*.py"
  - "packages/api/**/urls.py"
  - "scripts/export-openapi.sh"
---

Root `CLAUDE.md` points here. Moved from it verbatim (#4875).

### OpenAPI schema regeneration

**Always merge `origin/main` before regenerating `docs/api/openapi.json`.**

`scripts/export-openapi.sh --check` (the `api:schema-drift` gate) does two things:
it verifies self-consistency (the committed schema matches the branch's code), and
on any non-default branch it runs `scripts/check-schema-regression.py` against
`origin/main`'s committed schema, failing if a path or schema component present on
main is missing. A deliberate removal is declared in
`scripts/schema-removal-allowlist.txt`. So a branch behind main that drops
endpoints does fail the gate; do not under-trust it.

What it still cannot see: it compares against main, not the last release tag; it
checks only the *presence* of paths and schema components, not field types or
formats, or enum values; and it skips itself on `main`. Merging `origin/main`
first still matters because regenerating from a stale tree produces a schema
missing everything added to main since the branch was cut. The guard then forces
you to notice, but a clean merge-then-regenerate avoids the failure and keeps
your diff to your own changes.

Correct sequence:
```bash
git merge origin/main        # bring the branch up to date first
scripts/export-openapi.sh    # regenerate from the fully-merged codebase
git add docs/api/openapi.json && git commit
```

A `pre-commit` hook (`openapi-schema`) regenerates `docs/api/openapi.json`
automatically and re-stages it whenever a commit touches `packages/api/src/`, so a
forgotten regenerate after a serializer or `@action` change can't slip past local
review and surface only at merge (#642).

**Worktree gotcha (shared venv).** `scripts/wt new` symlinks `packages/api/.venv`
back to the main checkout, and the venv's editable install resolves `trueppm_api`
from whichever tree first ran `pip install -e` — the main checkout, not the
worktree. A naive `spectacular` run from a worktree therefore regenerates *main's*
schema into the worktree. `scripts/export-openapi.sh` guards against this by forcing
`PYTHONPATH` to its own checkout's `packages/api/src`, so both the manual command
and the pre-commit hook generate from the code you're actually committing. You no
longer need to set `PYTHONPATH` by hand when running it from a worktree.
