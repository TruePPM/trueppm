---
title: Release Process
description: How to cut a TruePPM release — version bump, changelog, tag, and publish.
---

This page documents the release process for `trueppm-suite`. Releases are created by running `scripts/release.sh` on `main`, which bumps all version manifests, rotates the changelog, commits, and creates an annotated git tag. Pushing the tag triggers the CI publish jobs.

## Prerequisites

Before cutting any release:

1. **All MRs for the milestone are merged.** Check with `glab issue list --milestone <version>`.
2. **`main` pipeline is green.** Releases are cut from a clean, passing `main`.
3. **Changelog fragments are present.** Every user-visible change should have a fragment in `changelog.d/`. Run `cat changelog.d/*.md` to preview the pending entries. (Do not run `scripts/assemble-changelog.sh` to preview — it assembles for real, consuming the fragments and rewriting `CHANGELOG.md`; the release script invokes it at the right moment.)
4. **Smoke test passes.**
   ```bash
   make release-smoke
   ```
   This boots the dev stack, seeds the demo project, and curls every shipped endpoint. Fix any failures before proceeding.
5. **Version-tense alignment.** Diff the docs under `packages/website/src/content/docs/` against `overview/roadmap.md` (the single source of truth) for version-tense drift: every version mentioned in past/present tense must be under the roadmap's **## Shipped** section; anything under **Underway** or **Planned** must read in future tense. Run `bash scripts/check-version-status.sh` (the same gate the `docs:version-accuracy` CI job runs).

   **When the version moves into Shipped — and when it does not (#2824).** `0.X` moves into the roadmap's **## Shipped** section when the release *line* reaches **the maturity that version promises** — for 0.4, the first `beta` tag. **Alpha prereleases on the way to that milestone do not promote it.** Promote it, and bump `SHIPPED` in `src/content/_release-status.mdx`, at that tag — not at the first tag on the line that happens to carry the version number.

   This is the one step on this checklist that is destructive if taken early, so it is worth being precise about. 0.1, 0.2, and 0.3 each reached their promised maturity at their first alpha, so promoting at `X.Y.0-alpha.1` was correct all three times — which is exactly why the habit is easy to carry into a line where it is wrong.

   Moving the version into **## Shipped** is what arms the *reverse* half of the gate: every `:::note[Ships in <version>]` callout on the tree becomes the same misinformation inverted, and `check-version-status.sh` fails until they are gone. `scripts/release.sh` acts on that automatically — it runs `scripts/remove-ships-in-callouts.sh --apply <MAJOR.MINOR>` during the cut and **deletes every such callout** (131 blocks across 78 pages for 0.4, measured 2026-08-30). Promote early and that deletion publishes unshipped features as available, with `check-version-status.sh` still passing, because it polices only the opposite direction. `scripts/check-early-promotion.sh` guards the worst case — it refuses an **alpha** cut against an already-promoted version whose callouts are still live, before any manifest is touched (override, for a version whose promised maturity genuinely is alpha: `--allow-early-promotion`).

   To run the sweep by hand ahead of the cut, use `bash scripts/remove-ships-in-callouts.sh <version> --apply --release <tag version>` for the mechanical ones, then hand-edit whatever it reports as flagged-not-removed — those need editorial judgment, not string surgery. Pages whose prose is already written for the shipped state (`license.md`'s Community-Edition list, for instance) need only the callout deleted.

   **A feature that is not in this tag.** A callout that names only `0.X` is deleted at the first tag cut after `0.X` is promoted. If the feature behind it lands in a later prerelease or patch, give the callout title the full target, `Ships in 0.X.0-beta.N` (or `0.X.0-rc.N`, `0.X.N`). The sweep, the early-promotion guard, and `check-version-status.sh` then leave it alone until a release at or past that target; once that tag exists, a surviving callout fails the gate. Write the same full target inside the callout body, because a bare `0.X` there reads as a claim about a shipped version. `documentedFor` and the getting-started sidebar badge take the same full target: write it in all three places. The declaration and the badge are held like the callout, and a badge that survives the tag fails the gate.

   Two more gates belong to the same pass. `bash scripts/check-ws-event-reachability.sh` asserts the published WebSocket taxonomy does not advertise an event no client can subscribe to, and inverts when the channel that makes one deliverable ships. And the **declaration-coverage ratchet** inside `check-version-status.sh` requires every page under `features/`, `administration/` and `getting-started/` to either declare `documentedFor` or be hash-recorded in `packages/website/docs-declaration-baseline.txt` — re-record with `bash scripts/check-version-status.sh --update-baseline` after a release sweep touches those pages.

   Two link gates run on every docs change and matter most at the cut, because the callout sweep rewrites pages in bulk, and a docs version cut adds a whole frozen tree. `python3 scripts/check-docs-internal-links.py` (CI `docs:internal-links`) fails on an internal link to a missing page, heading anchor, asset, or repository file; it reads the Markdown source, so run it again after you cut a docs version (step 7 for the previous minor, or [Cut the docs version](#cut-the-docs-version) after the tag), and it checks the frozen tree's `/<version>/…` links against the frozen pages. `python3 scripts/check-docs-api-routes.py` (CI `docs:api-routes`) fails on a documented `METHOD /api/v1/…` route that `docs/api/openapi.json` no longer has — which is what an endpoint removed during the release line leaves behind.
6. **Migrations are squashed (minor boundaries only).** At each `0.x → 0.(x+1)` minor cut — not for patch/alpha/beta/RC bumps within a series — collapse each app's migration history with Django's non-destructive `replaces=` squash (`python manage.py squashmigrations <app> <start> <end> --no-optimize`), per the migration-discipline rules in `.claude/rules/migrations.md` (rule 6). **Always pass `--no-optimize`** — without it the optimizer silently drops any `elidable=True` `RunPython`/`RunSQL` data operation from the migrations being replaced, which is how the 0.4 squashes of access, notifications, projects, teams, and webhooks lost real data steps (#4320). `packages/api/tests/test_squash_data_op_parity.py` is the automated backstop that now catches an elided data op if `--no-optimize` is ever skipped again. The originals stay on disk, so fresh installs use the collapsed migration while existing databases upgrade as a no-op — never hand-write a regenerated `0001_initial`, which cannot reproduce the non-regenerable ops (the ltree/pg_trgm/btree_gist extensions, the GiST `wbs_path` index, the `historicaltask` composite index). Before squashing, refresh the list of already-released migrations with `git fetch --tags && python3 scripts/check-migration-constraint-safety.py --update-released` and commit `scripts/released-migrations.txt` if it changed: the constraint-safety gate exempts a `replaces=` squash only when every migration it replaces is on that list. After squashing, run `ruff check --fix <migrations> && ruff format <migrations>` and confirm `python manage.py makemigrations --check --dry-run` reports *No changes detected*. Any deferred per-app squash work is tracked in the milestone issue for the cut (e.g. #1360 for 0.4).
7. **The previous minor's docs version is cut.** The version selector must already offer the last stable minor, because this release moves the live docs further past it. If `node scripts/cut-docs-version.mjs --check` does not list it, do [Cut the docs version](#cut-the-docs-version) for that tag first. Not needed for a patch, alpha, beta or RC within a series.

## Version scheme

TruePPM follows [semantic versioning](https://semver.org/). The script manages both stable and pre-release series:

| Command | Example | Result |
|---------|---------|--------|
| `./scripts/release.sh patch` | `0.1.0 → 0.1.1` | Bugfix release |
| `./scripts/release.sh minor` | `0.1.0 → 0.2.0` | New features, backwards-compatible |
| `./scripts/release.sh major` | `0.1.0 → 1.0.0` | Breaking changes |
| `./scripts/release.sh minor alpha` | `0.1.0 → 0.2.0-alpha.1` | Start alpha series |
| `./scripts/release.sh alpha` | `0.2.0-alpha.1 → 0.2.0-alpha.2` | Next alpha |
| `./scripts/release.sh beta` | `0.2.0-alpha.2 → 0.2.0-beta.1` | Promote to beta |
| `./scripts/release.sh rc` | `0.2.0-beta.1 → 0.2.0-rc.1` | Promote to RC |
| `./scripts/release.sh release` | `0.2.0-rc.1 → 0.2.0` | Finalize pre-release |
| `./scripts/release.sh 1.2.3` | explicit | Pin to specific version |

**Pre-release CHANGELOG behavior:** Alpha/beta/RC bumps do NOT rotate the `[Unreleased]` section — notes accumulate until the final stable release.

### Confirmation gate

Before any manifest is touched, the script shows the computed version as a **suggestion** and asks you to confirm it. Because every release cuts two immutable tags (`v<semver>` and `scheduler-v<pep440>`), this is the last point at which a wrong stage or a stale base can be caught:

```text
About to cut a release:
  current : 0.2.0-alpha.1
  new     : 0.3.0-alpha.1   <- suggested
  tags    : v0.3.0-alpha.1, scheduler-v0.3.0a1
  note    : pre-release — CHANGELOG will not be rotated
Enter to accept 0.3.0-alpha.1, type an explicit version to override, or 'q' to abort:
```

- **Enter** accepts the suggested version.
- **Type an explicit semver** (e.g. `0.2.0-beta.1`) to override — the prompt re-displays with the new version and its tags so you re-confirm before proceeding.
- **`q`** aborts without writing anything.

Pass `-y` / `--yes` (or set `RELEASE_ASSUME_YES=1`) to accept the computed version without the prompt — required for non-interactive runs, which otherwise **fail closed** rather than auto-cut a tag:

```bash
./scripts/release.sh minor --yes        # accept the computed 0.2.0 non-interactively
```

## Step-by-step: stable release

```bash
# 1. Ensure you're on a clean, up-to-date main
git checkout main && git pull origin main
git status              # must be clean

# 2. Verify the milestone is complete
glab issue list --milestone 0.2   # should return 0 open issues

# 3. Run the smoke test
make release-smoke

# 4. Cut the release
./scripts/release.sh minor        # e.g. 0.1.0 → 0.2.0

# 5. Review the generated commit and tag
git log --oneline -3
git show v0.2.0 --stat

# 6. Push — this triggers the CI publish jobs
git push origin main v0.2.0
```

The `git push origin main v0.2.0` command triggers the CI **publish stage**:
- `api:publish` — builds the API Docker image, Trivy-scans it, generates a CycloneDX SBOM (Syft), pushes it to the internal GitLab container registry **and** to the public GHCR (`ghcr.io/<user>/api:<version>` + `latest`), then Cosign-signs the GHCR digest keyless and attaches the SBOM as a CycloneDX attestation
- `web:publish` — same as above for the web image (`ghcr.io/<user>/web`)
- `helm:publish` — packages and pushes the Helm chart to `oci://ghcr.io/<user>/charts`, then Cosign-signs the pushed chart digest
- `api:build:pypi` then `api:publish:pypi` — builds, then publishes `trueppm-api` to PyPI via Trusted Publishing (see [PyPI Trusted Publishing](#pypi-trusted-publishing-one-time-setup))
- `release:create` — creates the GitLab release entry
- `release:github` — creates the GitHub Release on `TruePPM/trueppm`. It waits up to 15 minutes for the push mirror to deliver the tag, checks the tag points at the pipeline's commit, and fails unless both `linux/amd64` and `linux/arm64` are in the API and web image indexes on GHCR. It reuses the `GHCR_TOKEN` CI/CD variable, so that token needs write access to `TruePPM/trueppm` contents as well as package write (a classic PAT with `repo` and `write:packages`); narrowing it to packages-only breaks the job. If the job fails with "did not reach github.com", fix the push mirror (Settings → Repository → Mirroring repositories) and retry the job; a 401 or 403 means the token is expired or under-scoped. The GitHub pre-release badge follows `scripts/classify-release-tag.sh` (set for any tag that is not strictly `vX.Y.Z`), while the publish jobs move the `latest` image aliases on every `v*` tag today, so for an alpha, beta or release candidate the two can differ.

Since the 0.4 beta, **GHCR is the public release target**, not an optional mirror. The image/chart publish jobs push to GHCR in addition to the internal GitLab container registry, and a missing `GHCR_USER`/`GHCR_TOKEN` **fails the job** rather than skipping — so a release tag can never appear to succeed without the public artifacts landing. Cosign signing is keyless (Sigstore via the GitLab `SIGSTORE_ID_TOKEN` OIDC audience) and needs no key material. Configure `GHCR_USER` + `GHCR_TOKEN` (Masked + Protected) before pushing a release tag.

Additionally, pushing the `scheduler-v*` tag triggers `scheduler:build`, `scheduler:wheel-smoke`, then `scheduler:publish`, which publishes `trueppm-scheduler` to PyPI.

### Cut the docs version

Do this once per minor, after the stable `vX.Y.0` tag is pushed. It freezes the docs as they stood at that tag under `/X.Y/`, so people on that release can pick it in the version selector while the live site moves on as "Next (unreleased)".

1. From the repository root, on a branch, run the script with the tag and the version:

   ```bash
   git fetch origin tag v0.4.0 --no-tags
   node scripts/cut-docs-version.mjs v0.4.0 0.4
   ```

   It reads the tag, not your checkout, so it does not matter how far `main` has moved. It writes the pages, their images, the sidebar and the imported partials, and prefixes the pages' links with the version. It stops with an error if a page uses something it has no rule for.
2. Commit the generated files on their own, so a reviewer can skip them.
3. Add the entry to `versions` in `packages/website/astro.config.mjs`, for example `{ slug: "0.4", label: "v0.4" }`. Always run the script first: with an entry but no snapshot, the next build copies the current docs instead.
4. Check the result:

   ```bash
   node scripts/cut-docs-version.mjs --check
   python3 scripts/check-docs-internal-links.py
   (cd packages/website && npm run build)
   ```

Do not edit a frozen version by hand. `--check` runs in CI (`docs:frozen-versions`) and fails when a file differs from its tag. The checks that keep live docs current skip frozen versions; the link, build and diagram checks still cover them. To pick up docs fixes from a patch release, delete the version's three locations and run the script again with the patch tag, for example `v0.4.1 0.4`:

- `packages/website/src/content/docs/X.Y/`
- `packages/website/src/content/versions/X.Y.json`
- `packages/website/src/assets/*/X.Y/`

A page added after the tag does not exist in the frozen version, so switching to that version from such a page shows the 404 page.

## Scheduler releases

The scheduler package (`packages/scheduler`) is released **in lockstep** with the rest of the platform: `scripts/release.sh` bumps all manifests to the same version and creates both tags in one run. The same version is translated to PEP 440 for the scheduler's `scheduler-v*` tag (e.g. `0.2.0-alpha.1` → `scheduler-v0.2.0a1`).

```bash
# One release run produces both tags
./scripts/release.sh minor          # bumps all manifests including scheduler
git push origin main v0.2.0 scheduler-v0.2.0
```

The `scheduler:build`, `scheduler:wheel-smoke` and `scheduler:publish` CI jobs fire on `scheduler-v*` tags; the last publishes to PyPI and needs the other two.

## PyPI Trusted Publishing (one-time setup)

### Build and upload are separate jobs

Each PyPI package releases as a pair of jobs: `scheduler:build` / `scheduler:publish`, `mcp:build` / `mcp:publish`, and `api:build:pypi` / `api:publish:pypi`. The `*:build` job installs the build tooling, builds the sdist and wheel (and, for scheduler and mcp, the CycloneDX SBOM), and holds **no** OIDC tokens. The publish job is the only one that declares `id_tokens:`; it receives `dist/` through `needs:`, checks it against the `SHA256SUMS` the build job recorded (`scripts/ci/dist_digests.py`), and then runs nothing but `pypi-attestations` signing, the PyPI `mint-token` exchange, and `twine upload`. The release-notes jobs (`scheduler:release`, `mcp:release`) read their dotenv report from the `*:build` job.

The point is that code from a compromised build dependency never runs next to a minted PyPI or Sigstore identity. Two pins back that up:

- `[build-system].requires` in each `packages/*/pyproject.toml` pins `hatchling` exactly (`hatchling==1.33.0`), and `python -m build` runs with `--no-isolation` so hatchling's own dependencies come from the hash-verified install rather than a fresh resolve. The environment the SBOM describes in `scheduler:build` and `mcp:build` is synced from `uv.lock` as wheels only (`uv sync --frozen --no-install-project --no-build`), and the package itself is then installed from the wheel that was just built. The SBOM does not describe the build backend.
- The tooling is installed with `pip install --require-hashes` from `.gitlab/ci/publish-build.txt` (build, hatchling, cyclonedx-bom, uv) and `.gitlab/ci/publish-upload.txt` (twine, pypi-attestations). Regenerate them from the matching `.in` files with `uv pip compile --generate-hashes --universal --python-version 3.11 -o <name>.txt <name>.in`, and bump the hatchling pin in all three `pyproject.toml` files and `publish-build.in` together.

`scheduler:wheel-smoke` installs the built wheel in a clean environment and runs a subset of the test suite against it. It is a job of its own because it installs `numpy`, `pytest` and `hypothesis` at the version ranges the wheel declares, while every install in a `*:build` or publish job is hash-verified. It takes `dist/` as an input and exports no artifact, and `scheduler:publish` needs it.

`scripts/check-build-system-pins.sh` (`make build-system-pins-check`, the `ci:build-system-pins` check in the `ci:static` job) fails on an unpinned `[build-system].requires`, a hatchling pin that drifts from `publish-build.in` or from the hatchling pin in the compiled `publish-build.txt`, a requirement without a hash, an unhashed `pip install` of the toolchain in `.gitlab-ci.yml` (including one folded across lines or spelled `pip3.11 install`), or a job that holds `PYPI_ID_TOKEN` and builds (`python -m build`, `uv build`, `pyproject-build`) or installs anything beyond the hashed `publish-upload.txt`. The check is text-based: it does not follow `extends:` or `default:`, nor a script file a job calls. The manual `ci:pypi-mint-probe` job still builds and holds tokens in one job, but it installs the same hash-verified files.

`scripts/check-publish-artifact-installs.py` (`make publish-artifact-installs-check`, the `ci:publish-artifact-installs` check in the same job) covers the build jobs too: starting from each job that declares `PYPI_ID_TOKEN`, it follows `needs:` to every job whose artifacts are uploaded and fails on an install that is not hash-verified, including one in a script the job runs, an `extends:` parent or a `!reference`. It also fails when a job runs `twine upload` without `scripts/ci/dist_digests.py verify` before it. To run something at open version ranges, put it in a job that exports no artifact.

`scheduler:publish`, `mcp:publish`, and `api:publish:pypi` all authenticate to PyPI via **Trusted Publishing** (GitLab OIDC) — none carries a static `PYPI_TOKEN` on its publish path (`api:publish:pypi` was migrated off one in #3943). Each job presents a short-lived GitLab ID token that PyPI exchanges for a single-use, project-scoped upload token. For that exchange to succeed, a **Trusted Publisher must be registered on the corresponding PyPI project** whose claims match the pipeline exactly. This is a **one-time PyPI-side configuration per package** — do it **before the first tag** that publishes via OIDC, or the `mint-token` step fails `HTTP 422` before anything is uploaded.

On PyPI → the project (`trueppm-scheduler`, `trueppm-mcp`, or `trueppm-api`) → **Manage → Publishing → Add a new publisher (GitLab)**:

| Field | `trueppm-scheduler` | `trueppm-mcp` | `trueppm-api` |
|---|---|---|---|
| Namespace | `trueppm` | `trueppm` | `trueppm` |
| Project name | `trueppm` (the repo is `trueppm/trueppm`) | `trueppm` | `trueppm` |
| Top-level pipeline file path | `.gitlab-ci.yml` | `.gitlab-ci.yml` | `.gitlab-ci.yml` |
| Environment name | `pypi-scheduler` — must exactly match the `environment:` block on `scheduler:publish` | `pypi-mcp` — must exactly match the `environment:` block on `mcp:publish` | `pypi-api` — must exactly match the `environment:` block on `api:publish:pypi` |

The values must match the running job: namespace/project come from the repo path (`gitlab.com/trueppm/trueppm`), and the environment field must match what that job declares (a mismatch, including a blank value where the job declares a name, makes the OIDC claims mismatch and PyPI returns 422). After registering the publisher, **retry the job on the existing tag** — no re-tag is needed; it rebuilds from the tag and the fix is purely PyPI-side.

**`trueppm-api` specifically:** register the `pypi-api` publisher **before the next `v*` tag**. `api:publish:pypi` is tag-only, so this MR's own pipeline cannot exercise it — the migration lands in `.gitlab-ci.yml` but is unproven until that tag runs. Every `trueppm-api` version through `0.4.0-beta.3` was published under the old static-token job and carries no attestation.

When a future package is migrated from a static token to OIDC, complete this PyPI-side registration as part of the migration, not after the first failed tag.

## Enterprise release

After pushing the OSS tag, run the enterprise repo's own `scripts/release.sh` from a `trueppm-enterprise` checkout (the `--oss-tag` flag belongs to that script, not to the OSS `scripts/release.sh`):

```bash
cd ../trueppm-enterprise
./scripts/release.sh --oss-tag v0.2.0
```

The enterprise script pins `TRUEPPM_OSS_TAG` to the OSS release and bumps the enterprise version independently.

## Hotfix procedure

A critical fix for an already-released version merges to `main` and ships in the next
release of the line under development. `scripts/release.sh` has no from-tag mode, so it
cannot cut a patch release from an older tag. A requested 0.4.x patch, or the first
maintenance release, would need that mode built first. The policy is in
[`SECURITY.md`](https://gitlab.com/trueppm/trueppm/-/blob/main/SECURITY.md#supported-versions).

## What the script modifies

| File | Change |
|------|--------|
| `packages/scheduler/pyproject.toml` | `version = "x.y.z"` |
| `packages/api/pyproject.toml` | `version = "x.y.z"` |
| `packages/web/package.json` | `"version": "x.y.z"` |
| `packages/api/src/trueppm_api/settings/base.py` | `SPECTACULAR_SETTINGS["VERSION"]` set to the base semver (pre-release suffix stripped) |
| `docs/api/openapi.json` | Regenerated via `scripts/export-openapi.sh` so the committed schema matches the tag |
| `CHANGELOG.md` | `[Unreleased]` → `[x.y.z] - YYYY-MM-DD` (stable only) |

The Helm chart version in `packages/helm/Chart.yaml` is kept in sync manually — bump `version` and `appVersion` to match before running `release.sh`. Keep `appVersion` as the **bare** semver (`0.4.0`): the chart's default image tag is derived as `v<appVersion>` to match the v-prefixed tags `api:publish` / `web:publish` push, so a v-prefixed `appVersion` would render `vv0.4.0`. `scripts/helm-structure-check.sh` asserts both halves.

## Troubleshooting

**"Tag vX.Y.Z already exists"** — the tag was already pushed. Check if the CI jobs ran correctly; if the images are already published, no action is needed.

**"already exists on origin" / "already exists on PyPI"** — `release.sh` checks origin's tags and PyPI (`trueppm-scheduler`, `trueppm-mcp`, `trueppm-api`) before bumping anything. A published version is never re-cut: PyPI uploads are immutable, so cut the next version instead. If it says it "could not read" origin or PyPI, it refuses rather than assume the version is free; fix network access and re-run.

**`git fetch --tags` says "would clobber existing tag"** — your clone holds a local tag that differs from `origin`'s published one. Repair each with `git tag -d <tag> && git fetch origin tag <tag>`.

**"Working tree is not clean"** — stash or commit pending changes before running the script.

**"[Unreleased] section is empty"** — add changelog fragments to `changelog.d/` and run `bash scripts/assemble-changelog.sh` to populate `[Unreleased]` before releasing.

**`scheduler:publish` / `mcp:publish` / `api:publish:pypi` fails `HTTP 422` at the `mint-token` step** — PyPI has no Trusted Publisher matching the pipeline's OIDC claims (it builds and signs the wheel correctly, then fails *before* any upload, so nothing is published). Register the publisher as described in [PyPI Trusted Publishing](#pypi-trusted-publishing-one-time-setup) above, then retry the job on the existing tag — no re-tag needed. The job prints PyPI's exact reason from the 422 response body to the log, so read it to confirm the mismatched claim (most often an environment name that differs from the one the job declares).

**`scheduler:publish` / `mcp:publish` / `api:publish:pypi` fails `InvalidDistribution: ... has no associated attestations`** — `twine --attestations` is an opt-in gate, not filesystem discovery: it only attaches `.publish.attestation` sidecars that are passed to it as explicit arguments. The `twine upload` command must list the sidecars (`dist/*.publish.attestation`) alongside the dists, or it rejects the upload before anything is published. (Fixed in #1390 for `scheduler:publish`; the same shape applies to any job built on this pattern.)

**CI publish job fails** — the failure is in the build or push itself (Docker build error, registry outage, expired credentials), so read the job log. Since the 0.4 beta a *missing* `GHCR_TOKEN`/`GHCR_USER` **fails** the image/chart publish jobs with an actionable error (GHCR is the public release target, not optional) — set both in GitLab CI/CD variables (Settings → CI/CD → Variables, Masked + Protected) with a PAT that has `write:packages` scope before tagging. `api:publish:pypi` no longer has a token to be absent (#3943) — it now fails loudly at the `mint-token` step if the Trusted Publisher isn't registered, per the entry above.
