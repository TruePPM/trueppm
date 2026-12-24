---
paths:
  - "scripts/resolve-prev-web-image.sh"
  - "scripts/helm-install-drill.sh"
  - "packages/web/Dockerfile"
  - "packages/helm/**"
  - "packages/website/src/content/docs/getting-started/upgrade.md"
---

Root `CLAUDE.md` points here. Moved from it verbatim (#4875).

## Upgrade compatibility

**Once TruePPM reaches GA (1.0), every supported upgrade path — one minor version at
a time (1.2→1.3, 1.3→1.4, …) — must complete without blank-screening a client that is
still holding the previous minor's web assets.** This is a hard release-gate
requirement at GA, not a best-effort. Set 2026-10-10 against #4341's web
rolling-update version-skew investigation.

- **Scope is sequential only.** The guarantee covers X.Y → X.(Y+1). It does **not**
  cover skipping a minor in one step (X.Y → X.(Y+2) or further) — that is not a
  supported upgrade path. Document this explicitly in
  `packages/website/src/content/docs/getting-started/upgrade.md` once GA planning starts, the same way Kubernetes
  documents its own version-skew policy rather than leaving it implied.
- **Pre-GA (current state: alpha/beta) this is not a hard requirement.** ADR-1249
  (the web image retains the immediately previous published release's hashed assets)
  ships the mechanism now because it is good practice and cheap, but a
  beta.6→beta.8 jump that skips beta.7 is not held to this bar before 1.0.
- **Mechanism**: ADR-1249. The web image publish step resolves the previous image to
  bake assets from as the latest tag in the current `major.minor` line if one exists,
  else the latest published tag of the immediately previous line — the fallback is
  what makes a minor-to-minor jump covered, not just a beta/rc bump within one line.
- **Withdrawn releases do not count.** `scripts/resolve-prev-web-image.sh` drops
  `SKIP_PREV_WEB_VERSIONS` (default `0.4.0-beta.7`) before picking. The Helm
  drill's analogous `SKIP_PREV_CHART_VERSIONS` was removed in #4347 once
  0.4.0-beta.8 published and SemVer precedence alone kept beta.8 ahead of the
  withdrawn beta.7 on every call site that resolver has — it has no
  self-exclusion mode, so there was never a path back to beta.7 once a newer
  version existed. `SKIP_PREV_WEB_VERSIONS` did **not** go with it: this
  resolver's `--below` mode is used by the release tag's own publish job
  (`web:publish` / `web:publish:arm64`) specifically to exclude *itself* from
  the candidate set on a re-run, and retrying that job against the
  `v0.4.0-beta.8` tag after its image is already published would otherwise
  fall through to beta.7 — the next-highest published version — with no
  release-shaped condition that retires the risk. See
  `scripts/resolve-prev-web-image.sh`'s header comment for the full
  reasoning. The two scripts are therefore no longer required to change in
  lockstep.
- **Partly enforced.** The resolver's previous-line fallback is unit-tested
  (`scripts/tests/resolve-prev-web-image.test.sh`), `ci:build-deploy-images` builds
  every MR's web image with the prior release's assets and requires them served,
  and the Helm demo-upgrade drill asserts HEAD serves the pre-upgrade release's
  assets. No drill yet runs a real minor-to-minor upgrade (the demo-upgrade drill
  is same-line). Before the first GA release, add one, and make verifying this
  guarantee part of `/pre-release full` for every GA and later minor release.
