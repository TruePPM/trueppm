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
version, so removing an entry takes effect after that MR merges.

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
- Every `completeness-check` and `/fix-diff` run is on Opus (a `fix-mr` re-check is exempt).
- The rest of the pre-MR batch needs a line each; `n/a (<why>)` is a normal answer.
- `skipped (<reason>)`, the user's call, satisfies a slot and is printed by the job.

## Running it

`python3 scripts/check-rigor-floor.py --list` shows the floor paths the branch touches;
`--file <draft.md>` checks a drafted description. After editing the description, retry the job.

## Limits

The CI job lives in `.gitlab-ci.yml`, outside the tag-job rule, so an MR can edit or remove the
job itself; a reviewer has to see that. The Helm rule matches key names, so editing only a list
item under one (a dropped capability's name) is missed. Tag-job detection reads the YAML as
text, not as GitLab merges it.
