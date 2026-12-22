# Dead-code and duplication checks (#1309)

| Tool | Version | License | Where it runs | Config |
|---|---|---|---|---|
| knip (web dead code) | `packages/web/package.json` | ISC | `web:knip` check in `web:static` (blocking, #3375) | `packages/web/knip.jsonc` |
| vulture (api + scheduler dead code) | 2.16 | MIT | `api:dead-code` check in `api:static` | `scripts/vulture_allowlist.py` |
| jscpd (web + api duplication) | 5.4.4 | MIT | `lint:duplication` check in `lint:repo-static` | `scripts/check-duplication.py` |

vulture and jscpd are pinned in their scripts and fetched on demand (`pip install`
in CI, `uvx` or `npx` locally). Neither is a project dependency, and neither ships
in any distribution. Both host jobs run on every MR and on `main`, so no
`changes:` list can skip a scan.

Run them with `make dead-code-check duplication-check`. Offline, with the tool
not cached, a local run prints `SKIPPED`; CI fails instead.

## What "non-blocking" means here

A result over its baseline prints `WARN` and the check passes. A tool that cannot
run, or a failed self-test, still fails the job: a scan that did not happen must
not read as clean.

## Baselines (measured 2026-12-21)

| Measure | Result | Recorded limit |
|---|---|---|
| vulture, confidence 80+, after the allowlist | 0 (18 before, all framework signatures) | 0 |
| vulture, confidence 60 | 2349 | 2349 (`scripts/quality_baselines.json`) |
| jscpd, `packages/web/src` | 2.06% duplicated lines, 491 clones | 2.2% |
| jscpd, `packages/api/src` | 1.03% duplicated lines, 221 clones | 1.2% |

Most confidence-60 findings are Django reflection (model fields, `Meta`,
serializer methods), so that number is a trend line rather than a to-do list.

## Ratchet plan

1. **Lower, never raise.** When a run reports a smaller number, lower the value in
   `scripts/quality_baselines.json` in the same MR. Raising one needs a reason in
   the commit message.
2. **Make it blocking.** Add `--enforce` to the two script lines in
   `.gitlab-ci.yml` (not the `--self-test` lines) once `main` has shown no `WARN`
   for a full release. The vulture confidence-80 level is already at zero and is
   the first candidate.
3. **Narrow the confidence-60 noise.** Allowlist the reflection patterns
   (`--ignore-decorators`, `--ignore-names`), then lower the ceiling. A promotion
   to a per-finding baseline only makes sense once the count is in the hundreds.
