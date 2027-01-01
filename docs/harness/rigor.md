# Rigor floor

Release, security-gate, image-signing and CI-image changes cannot ship through the lightest gate
path. `.claude/rigor.json` lists them; `scripts/check-rigor-floor.py` (CI job `lint:rigor-floor`,
MR pipelines) fails an MR that touches one without a strict `## Gates` ledger. Ported from
blueprint (#4874) with one level instead of three.

## What counts as a floor path

- `strict`: globs. Release scripts and the `/release` and `/pre-release` skills,
  `resolve-prev-web-image.sh`, the scripts a tag-pipeline job executes (publish, image push and
  signing helpers, registry and Docker Hub auth, wheel and asset smoke checks) and the scripts
  `release.sh` calls, security-gate inputs (`osv-scanner.toml`, `.trivyignore.yaml`,
  `.semgrep/**`, `.gitleaks.toml`, the license and suppression checks, and the ZAP scan's
  `.zap/**`, scan script and suppression check), SBOM attestation,
  `.gitlab/ci-images/**`, Claude Code settings and hooks, and the checker with its config and
  its two libraries (`ledger_lines.py`, `forge_http.py`).
- `tag_jobs`: in a CI file, only a change to a job a tag pipeline runs, or to a block it
  inherits from.
- `ci_jobs`: jobs in those files whose own block counts when it changes: `lint:rigor-floor`,
  the floor's own job.
- `content`: under `packages/helm/**`, only a changed line naming a security-context key
  (matched case-insensitively, so `podSecurityContext` counts); in `.gitlab-ci.yml`, any
  changed line that names the checker or its job.

The script list is kept honest by the self-test: every `scripts/*.sh|py|json` a tag-pipeline
block references must match a `strict` glob, so a script newly wired into a tag job fails the
self-test until it is added. Three are exempt in `TAG_SCRIPT_EXEMPT` (in the checker), each with
a reason: `check-mermaid-rendered.sh`, `ci/fetch-conformance-inputs.py` and
`gen-scheduler-conformance-report.py` run on a tag but upload nothing (the report's upload is
`ci/upload_generic_package.py`, which is `strict`). Package metadata a tag
job reads (`pyproject.toml`, `server.json`, `package-lock.json`) is not covered; version bumps
there are the normal release flow.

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
- Off the floor, the full `regression-check` is conditional and other branches record
  `regression-check/stale-mocks` (`.claude/skills/regression-check/SKILL.md` § When the full
  read runs). That line does not satisfy this requirement: a floor MR still runs the full read.
- Every `completeness-check` and `/fix-diff` run is on Opus. The check cannot infer a model, so
  the line must say it, and it reads the model from the first field of the parenthetical (a
  leading `round N` is skipped): `gate: completeness-check/fix-diff — <N> findings (opus)`. A bare
  line, `(sonnet; opus unavailable)` and `(sonnet; opus)` all fail as "ran below opus". The
  parenthetical parses fine; only a parenthesized gate *name* is dropped.
- The one exemption is by design: a `/fix-mr` Tier-2 re-check on Sonnet. It applies only to a
  `completeness-check/fix-diff` line whose parenthetical has `fix-mr` as a whole `;`- or
  `,`-separated field, as `/fix-mr` writes it: `… — <N> findings (sonnet; fix-mr; …)`. `fix-mr`
  on a round-1 line, inside another word (`no fix-mr needed`) or outside the parenthetical gets
  no exemption.
- `security-review` and `regression-check` cannot be `n/a` on a floor MR; only the four batch
  gates may.
- The rest of the pre-MR batch needs a line each; `n/a (<why>)` is a normal answer.
- `skipped (<reason>)`, the user's call, satisfies a slot and is printed by the job. It is the
  author's or user's assertion; the check does not verify it.
- Every `gate: … ran` line, model claim and `rigor: strict` is an author attestation. The job
  proves a ledger of the right shape exists, not that the gates ran or on which model.
- A ledger line after an unterminated `<!--` (GitLab hides the rest) or indented four spaces
  (rendered as code) does not count, so a nested bullet indented that far is not read either.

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

In CI the job runs the check from the BASE copy of the checker and its two libraries
(`git show $CI_MERGE_REQUEST_DIFF_BASE_SHA:<file>` into a temp directory, with the working tree
as the repo), so an edit to the checker or its libraries alone cannot change its own verdict. The job fails closed (exit 2) on an empty or unresolvable base, and runs the base copy with `python3 -I` and an inline `PYTHONPATH`. When the base has no checker
(the MR that introduces it) the branch copy runs. `--self-test` always runs the branch copy.

## Limits

The floor is read at the merge base of the MR (`CI_MERGE_REQUEST_DIFF_BASE_SHA`), not the
target tip, so a long-lived branch is held to the older, possibly narrower floor.

The checker, its two libraries and the job definition are judged by the MR's own copy unless the
job runs them from base: the job does that for the checker and libraries when the base has them,
but the job definition itself is read from the branch's `.gitlab-ci.yml`. A change to the job
block is a floor hit, so it needs a strict ledger, and a reviewer has to read it. The Helm rule matches key names, so editing only a list
item under one (a dropped capability's name) is missed. Tag-job detection reads the YAML as
text, not as GitLab merges it.

Judge inputs that are still NOT guarded, because they come from the MR's own pipeline definition: the job's `extends` parent (`.fast-job`), top-level `variables:` and `default:` (a global `PYTHONPATH` or `PATH` change can bend the run; `python3 -I` plus the inline `PYTHONPATH` only covers `PYTHONPATH`), and the pipeline definition as a whole. Only a reviewer reading the diff covers those; a line naming `CI_MERGE_REQUEST_DIFF_BASE_SHA` is a floor hit so the ledger is at least strict.

Tag-job detection is a line-regex heuristic. It misses:

- `only: [tags]` and flow-style `rules: [{if: ...}]`;
- an `if:` that reaches the tag through another variable instead of naming `CI_COMMIT_TAG`;
- top-level `variables:`, `default:` and `include:` (for example `HELM_VERSION` and
  `HELM_SHA256`, which a tag job consumes);
- `extends` that cross files;
- `.gitlab/ci/**` subdirectories (only `.gitlab/ci/*.yml` is read).
