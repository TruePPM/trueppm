# Custom CI image for the `web:integration` job in .gitlab-ci.yml.
#
# Pre-installs Python 3 + libpq-dev/gcc, uvicorn, and the full editable-install
# dev-deps tree of packages/scheduler and packages/api on top of the official
# Playwright image. The integration job skips the ~3-minute apt+pip cold
# install on every main pipeline.
#
# Mirrors .gitlab/ci-images/api.Dockerfile — see #640 (ci-api image) and #651
# (ci-scheduler image) for the established pattern.
#
# Rebuilt by the `ci:build-integration-image` job when any of the following change:
#   - packages/api/pyproject.toml
#   - packages/scheduler/pyproject.toml
#   - .gitlab/ci-images/integration.Dockerfile
# or on a scheduled pipeline (weekly safety net for transitive drift).
#
# Tagged `:noble` — the Playwright base ships Ubuntu 24.04 noble, which provides
# Python 3.12. Both packages declare `requires-python = ">=3.11"` so 3.12 is in
# range.
#
# The Playwright version is pinned in FOUR places; bump them together:
#   1. the ARG default below
#   2. PLAYWRIGHT_BASE_TAG in .gitlab-ci.yml
#   3. "@playwright/test" in packages/web/package.json      (exact, no caret)
#   4. "playwright" in packages/website/package.json        (exact, no caret)
# then regenerate both lockfiles with `npm install --package-lock-only`.
#
# This list said "all three" and omitted packages/website, which is how #2797
# happened: an unrelated astro upgrade regenerated the website lockfile, its
# caret floated 1.58.2 → 1.61.1, and the docs build lost every Mermaid diagram —
# taking the whole page body with it — for 19 days on green pipelines. The list
# is now enforced by scripts/check-playwright-pins.sh (check: web:playwright-pins, in the lint:repo-static CI job)
# rather than by this comment, because a comment cannot fail a pipeline.
#
# PLAYWRIGHT_BASE is overridable so CI can build FROM our registry mirror of the
# Playwright image ($CI_REGISTRY_IMAGE/playwright-base) instead of pulling it
# anonymously from mcr.microsoft.com, which throttles cold pulls from CI runner
# IPs (401/429). The default keeps local `docker build` working out of the box.
ARG PLAYWRIGHT_BASE=mcr.microsoft.com/playwright:v1.62.1-noble@sha256:dcc5531e97840b9b5e794f2814476b21571c5124a3fca2267d73041f56e7580e
FROM ${PLAYWRIGHT_BASE}

# Python 3 + build deps for psycopg's C extension. curl is used by the
# integration job to poll the Django health endpoint. Ubuntu 24.04 enforces
# PEP 668 ("externally managed environments") on the system python, so we
# install dev-deps into a venv and put it on PATH — runtime `pip install -e`
# in the CI job then resolves to the venv automatically.
RUN apt-get update -qq \
 && apt-get install -y -qq --no-install-recommends \
      python3 python3-pip python3-venv python3-dev \
      libpq-dev gcc git curl \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/api-venv

ENV PATH="/opt/api-venv/bin:$PATH"

# pip >= 26.2.2 (emSign CA incident, #4645): pip always trusts its OWN vendored
# certifi bundle, and the venv above is seeded with the distro's older pip. Same
# direct-URL + SHA256 wheel as api.Dockerfile / scripts/ci/pip-floor.sh (#4642,
# #4643); keep it even once the distro pip catches up. The trailing assertion
# fails the build if the floor is not met.
RUN printf '%s\n' 'pip @ https://files.pythonhosted.org/packages/3f/06/3e4420302363fbb71be3c7f35ce042f54bfca330e3e66b3a2e3c4cca579f/pip-26.2.2-py3-none-any.whl --hash=sha256:fd7f4dfa8190e014013b9f08f3e973f4e4c26ffd179a204895533a7254813a70' > /tmp/pip-req.txt \
 && pip install --no-cache-dir --require-hashes -r /tmp/pip-req.txt \
 && rm /tmp/pip-req.txt \
 && python -c "import sys; from importlib.metadata import version; v=tuple(int(''.join(c for c in p if c.isdigit()) or 0) for p in version('pip').split('.')[:3]); sys.exit(0 if v >= (26,2,2) else 'pip %s is below the 26.2.2 floor (#4645)' % version('pip'))"

WORKDIR /opt/ci-deps

# Same metadata-only copy pattern as api.Dockerfile: dep wheels stay resident,
# the real source is layered on at CI runtime via `pip install -e packages/...`.
COPY packages/scheduler/pyproject.toml ./scheduler/pyproject.toml
COPY packages/scheduler/README.md      ./scheduler/README.md
# CHANGELOG.md is force-included into the scheduler wheel (scheduler
# pyproject force-include, #945), so the editable build below needs it present
# even in this metadata-only stub tree — otherwise hatchling fails the build
# with "Forced include not found".
COPY packages/scheduler/CHANGELOG.md   ./scheduler/CHANGELOG.md
COPY packages/api/pyproject.toml       ./api/pyproject.toml
COPY packages/api/README.md            ./api/README.md

# Stub source roots so hatchling can build the editable wheels. The stub
# packages are uninstalled at the end — only the dep wheels (+ uvicorn) remain.
# Real CI jobs then `pip install -e packages/scheduler[dev] packages/api[dev]`
# against the actual source.
#
# Run the CI job as a non-root user (Sonar dockerfile:S6471). The Playwright base
# ships `pwuser` (uid **1001**, the vendor's own browser-sandbox user); give it
# the venv so the job-time `pip install -e packages/...` editable re-link still
# writes.
#
# The uid matters beyond this chown, and this comment used to say 1000 (#3274).
# The ci-api and ci-scheduler images run as `ci` = uid 1000 and are what write
# the shared `.cache/pip` cache archives, so anything restored here is owned by
# 1000 and pip silently disables the cache for a uid-1001 process. That is why
# the integration jobs declare no api-pip cache entry: they cannot use one, and
# the dev-deps are resident in /opt/api-venv anyway. Verify with
# `docker run --rm --entrypoint sh <base> -c 'id pwuser'` before trusting it --
# it is the vendor's number, not ours, and it has moved before.
RUN mkdir -p scheduler/src/trueppm_scheduler api/src/trueppm_api \
 && touch scheduler/src/trueppm_scheduler/__init__.py \
          api/src/trueppm_api/__init__.py \
 && pip install --no-cache-dir -e "./scheduler[dev]" -e "./api[dev]" "uvicorn[standard]" \
 && pip uninstall --yes trueppm-scheduler trueppm-api \
 && rm -rf /opt/ci-deps \
 && chown -R pwuser /opt/api-venv
USER pwuser

WORKDIR /
