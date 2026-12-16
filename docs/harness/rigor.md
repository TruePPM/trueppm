# Rigor floor

Release, security-gate, image-signing and CI-image changes cannot ship through the lightest gate
path. `.claude/rigor.json` lists them; `scripts/check-rigor-floor.py` (CI job `lint:rigor-floor`,
MR pipelines) fails an MR that touches one without a strict `## Gates` ledger. Ported from
blueprint (#4874) with one level instead of three.

## What counts as a floor path

- `strict`: globs. Release scripts and the `/release` and `/pre-release` skills,
  `resolve-prev-web-image.sh`, security gates, SBOM attestation, `.gitlab/ci-images/**`, Claude
  Code settings and hooks, and the checker itself with its config and ledger reader.
- `tag_jobs`: in a CI file, only a change to a job a tag pipeline runs, or to a block it
  inherits from.
- `content`: under `packages/helm/**`, only a changed line naming a security-context key.

An added, edited, renamed-away or deleted path counts. The config is read from the MR's base
version (`git show <base>:.claude/rigor.json`), so removing or narrowing an entry takes effect
after that MR merges. A base with no `rigor.json` at all is the MR that introduces the floor: it
is judged by the file it adds, so it cannot deadlock itself. A base file that exists but does not
parse, or carries an unknown key, exits 2 and fails the job. The self-test asserts that every
seeded glob matches a tracked file, so a renamed script cannot leave its entry guarding nothing.

## What strict requires

```text
- gate: completeness-check — <N> findings (opus; …)
- gate: regression-check — <N> findings
- gate: security-review — <N> findings
- gate: rbac-check — n/a (<why>)
- gate: perf-check — n/a (<why>)
- gate: broadcast-check — n/a (<why>)
- gate: migration-check — n/a (<why>)
rigor: strict (floor: <path>)
```

- `completeness-check`, `regression-check` and `security-review` must have run. `n/a` and
  `incomplete` do not count, and a round-2 line does not stand in for round 1.
- Every `completeness-check` and `/fix-diff` run is on Opus (a `fix-mr` re-check is exempt). The check cannot infer a model, so the fix-diff line must
  say it: `gate: completeness-check/fix-diff — <N> findings (opus)`; a bare line fails as
  "ran below opus". The parenthetical parses fine; only a parenthesized gate *name* is dropped.
- `security-review` and `regression-check` cannot be `n/a` on a floor MR; only the four batch
  gates may.
- The rest of the pre-MR batch needs a line each; `n/a (<why>)` is a normal answer.
- `skipped (<reason>)`, the user's call, satisfies a slot and is printed by the job. It is the
  author's or user's assertion; the check does not verify it.

## Why it is a standalone job

The job reads the MR description from the API, so it cannot fold into an aggregate such as
`lint:repo-static` (#5090: tracker-reading gates stay out). It reads through the hardened opener
in `scripts/lib/forge_http.py`, retries 429 and 5xx with `Retry-After` (bounded), and fails
closed (exit 2) on any other read failure. With the API in reach, a failed read never falls back
to the frozen `CI_MERGE_REQUEST_DESCRIPTION`; that variable is used only where there is no API.
The ledger lines are read by `scripts/lib/ledger_lines.py`, the same reader the cost scripts use.

## Running it

`python3 scripts/check-rigor-floor.py --list` shows the floor paths the branch touches;
`--file <draft.md>` checks a drafted description. After editing the description, retry the job.

## Limits

The floor is read at the merge base of the MR (`CI_MERGE_REQUEST_DIFF_BASE_SHA`), not the
target tip, so a long-lived branch is held to the older, possibly narrower floor.

The CI job lives in `.gitlab-ci.yml`, outside the tag-job rule, so an MR can edit or remove the
job itself; a reviewer has to see that. The Helm rule matches key names, so editing only a list
item under one (a dropped capability's name) is missed. Tag-job detection reads the YAML as
text, not as GitLab merges it.
