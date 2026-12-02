# Custom CI image for the .api / .api-no-db job templates in .gitlab-ci.yml,
# and for the mcp:typecheck / mcp:test jobs.
#
# Pre-installs apt build deps (libpq-dev, gcc) and the full editable-install
# dev-deps tree of packages/scheduler, packages/api, and packages/mcp, so the
# api:* CI jobs skip the ~3.5-minute apt+pip cold install on every run and the
# mcp:* jobs skip their cold mcp[dev] install. MCP is a pure HTTP client
# (mcp[cli] + httpx, no Django/ORM — ADR-0186); its small dep tree overlaps the
# api dev tools already here, so baking it costs the api jobs almost nothing and
# avoids standing up a fourth CI image for two jobs.
#
# Rebuilt by the `ci:build-api-image` job when any of the following change:
#   - packages/api/pyproject.toml
#   - packages/scheduler/pyproject.toml
#   - packages/mcp/pyproject.toml
#   - .gitlab/ci-images/api.Dockerfile
# or on a scheduled pipeline (weekly safety net for transitive drift).
#
# Tagged `:$CI_API_TAG` — `py3.11-<digest>`, where the digest covers this
# Dockerfile and the three pyproject.toml files baked in below. The tag is
# content-stamped rather than fixed because our runners pull `if-not-present`:
# a fixed `:py3.11` is a name that does not change when its contents do, so a
# runner keeps serving the digest it cached and the same commit type-checks
# differently on different runners (#3275 — three digests, one commit, 41 mypy
# errors on one of them). Version-stamping mints a name no runner can hold.
# Same failure and same fix as `playwright-base` (#2825).
#
# Do NOT "simplify" this back to a fixed tag, and note that `pull_policy: always`
# is not an available substitute — these are self-hosted group runners and the
# job is rejected unless allowed_pull_policies is widened first.
#
# scripts/check-ci-api-tag.sh recomputes the digest and fails if CI_API_TAG in
# .gitlab-ci.yml no longer matches. Bump the py3.11 prefix to py3.12 when we
# move requires-python.
#
# Base image pinned by digest (#904 supply-chain hardening — OpenSSF Scorecard
# "Pinned-Dependencies"). Renovate (pinDigests) keeps the digest current; bump
# the tag + digest together. Resolve a new digest with:
#   docker buildx imagetools inspect python:3.11-slim --format '{{.Manifest.Digest}}'
# CI overrides this with the GitLab Dependency Proxy prefix so dind builds
# don't pull Docker Hub anonymously (#4201); the default keeps local and
# release builds unchanged.
ARG DOCKERHUB_PREFIX=docker.io

FROM ${DOCKERHUB_PREFIX}/python:3.11-slim@sha256:07d4824036af339fa1b6ef769cc99d9c10a141769538b52b3b597c84f7a7b535

# git is needed by drf-spectacular's schema diff and by diff-cover; libpq-dev +
# gcc build psycopg's C extensions.
#
# postgresql-client-16 (pg_dump + psql) is used by api:testdb-dump (dump the
# migrated schema) and the api:test shards (load it into the `migrated`
# template DB) — see #688. It must be v16 to match the postgres:16 service:
# pg_dump refuses to dump from a server newer than itself, and Debian bookworm's
# default postgresql-client is v15, so we pull v16 from the PGDG apt repo.
#
# The PGDG signing key is verified against a known sha256 (#904 supply-chain
# hardening) so a www.postgresql.org compromise / DNS hijack cannot substitute a
# malicious key (which would otherwise sign a substituted postgresql-client). If
# the sha256sum check ever fails, PostgreSQL re-published the key file: confirm
# the fingerprint is still ACCC4CF8 and bump the hash. The same pinned hash
# guards the stale-image fallback in .gitlab-ci.yml (ensure-pg-client).
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends \
      libpq-dev gcc git curl ca-certificates gnupg \
 && install -d /usr/share/postgresql-common/pgdg \
 && curl --proto '=https' --tlsv1.2 -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
      -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
 && echo "0144068502a1eddd2a0280ede10ef607d1ec592ce819940991203941564e8e76  /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc" | sha256sum -c - \
 && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" \
      > /etc/apt/sources.list.d/pgdg.list \
 && apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends postgresql-client-16 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/ci-deps

# Copy package metadata (pyproject + README) but NOT the source trees. The
# real source is layered on at CI runtime via `pip install -e packages/...`;
# the dev-dep wheels stay resident in the image so that re-install is a
# near-instant editable re-link rather than a 100s wheel download.
COPY packages/scheduler/pyproject.toml ./scheduler/pyproject.toml
COPY packages/scheduler/README.md      ./scheduler/README.md
# CHANGELOG.md is force-included into the scheduler wheel (scheduler
# pyproject force-include, #945), so the editable build below needs it present
# even in this metadata-only stub tree — otherwise hatchling fails the build
# with "Forced include not found".
COPY packages/scheduler/CHANGELOG.md   ./scheduler/CHANGELOG.md
COPY packages/api/pyproject.toml       ./api/pyproject.toml
COPY packages/api/README.md            ./api/README.md
COPY packages/mcp/pyproject.toml       ./mcp/pyproject.toml
COPY packages/mcp/README.md            ./mcp/README.md

# pip >= 26.2.2 (emSign CA incident, #4642): pip always trusts its OWN vendored
# certifi bundle and cannot be told otherwise, so any pip older than 26.2.2 still
# trusts the emSign roots that certifi dropped, whatever the OS trust store says.
# Install the wheel by direct URL with a hash so the upgrade does not depend on
# the bundle it is replacing. Keep this even once the base image ships a newer
# pip: it is the pin that makes the floor explicit.
RUN printf '%s\n' 'pip @ https://files.pythonhosted.org/packages/3f/06/3e4420302363fbb71be3c7f35ce042f54bfca330e3e66b3a2e3c4cca579f/pip-26.2.2-py3-none-any.whl --hash=sha256:fd7f4dfa8190e014013b9f08f3e973f4e4c26ffd179a204895533a7254813a70' > /tmp/pip-req.txt \
 && pip install --no-cache-dir --require-hashes -r /tmp/pip-req.txt \
 && rm /tmp/pip-req.txt

# Stub source roots so hatchling can build the editable wheels. The stub
# packages are uninstalled at the end — only the dep wheels remain. Real
# CI jobs then `pip install -e packages/scheduler[dev] packages/api[dev]`
# (or packages/mcp[dev]) against the actual source.
#
# Bake the exact drf-spectacular version docs/api/openapi.json was generated
# with, as a build-time cache belt. The SOURCE OF TRUTH for the pin is
# packages/api/pyproject.toml (`drf-spectacular[sidecar]==0.30.0`) — the api CI
# jobs run `pip install -e packages/api[dev]` at job start, so that runtime
# install enforces the pinned version even if this baked layer ever drifts (e.g.
# a stale-base MR rebuilding the shared image tag). Baking it here just avoids a
# runtime upgrade step in the common case. The 0.29->0.30 blank-field `oneOf`
# change that broke api:schema-drift fleet-wide (#2260) is why the version is
# pinned exact rather than ranged. Adopting a new version is deliberate: bump the
# pyproject pin, `uv lock --upgrade-package drf-spectacular`, bump this line, and
# regenerate the schema (scripts/export-openapi.sh) in one MR.
#
# Trust the CI checkout dir regardless of owner. GitLab's helper clones the repo
# as root into /tmp/builds, but the job's step_script runs as `ci` (uid 1000),
# so git aborts `git fetch origin` with "detected dubious ownership" unless the
# build dir is marked safe. Baking it here fixes every ci-api job at once, with
# no per-job `git config` line in .gitlab-ci.yml.
#
# Run the CI jobs as a non-root user (Sonar dockerfile:S6471, defense-in-depth
# for a build container that pulls the repo + third-party deps). uid 1000 owns
# the whole /usr/local tree so any job-time `pip install` writes without root —
# not just the `pip install -e packages/...[dev]` editable re-link into
# site-packages/bin, but also packages that drop data files under etc/ or share/.
# Chowning only lib+bin left those unwritable and failed installs with EACCES
# (#2236 — surfaced on scheduler:notebooks' jupyter install, same image pattern).
# setuptools >= 77 declares its license as a PEP 639 `License-Expression`; the
# 79.0.1 the base image bundles has no License field, so pip-licenses reports
# UNKNOWN and license:check:py fails the allow-list (#5241).
RUN mkdir -p scheduler/src/trueppm_scheduler api/src/trueppm_api mcp/src/trueppm_mcp \
 && touch scheduler/src/trueppm_scheduler/__init__.py \
          api/src/trueppm_api/__init__.py \
          mcp/src/trueppm_mcp/__init__.py \
 && pip install --no-cache-dir -e "./scheduler[dev]" -e "./api[dev]" -e "./mcp[dev]" \
 && pip uninstall --yes trueppm-scheduler trueppm-api trueppm-mcp \
 && pip install --no-cache-dir "drf-spectacular[sidecar]==0.30.0" \
 && pip install --no-cache-dir "setuptools==84.2.1" \
 && git config --system --add safe.directory '*' \
 && useradd --uid 1000 --create-home --shell /bin/bash ci \
 && chown -R ci /usr/local \
 && rm -rf /opt/ci-deps
USER ci

WORKDIR /
