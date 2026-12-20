# Read-only TruePPM MCP server (ADR-0186).
#
# A pure HTTP client of the TruePPM REST API — no Django, no database driver, no
# system libraries beyond the Python runtime. stdio is the primary transport (an
# AI client spawns the container and speaks MCP over the pipe); pass
# `--transport http` to serve the network transport for web assistants.
#
# Build context is this package directory:
#   docker build -t trueppm-mcp packages/mcp/
# Run (stdio):
#   docker run --rm -i -e TRUEPPM_API_URL=... -e TRUEPPM_API_TOKEN=... trueppm-mcp
# Run (HTTP, port 8000) — per-client auth, the network default (ADR-1656):
#   docker run --rm -p 127.0.0.1:8000:8000 -e TRUEPPM_API_URL=... \
#     trueppm-mcp --transport http --host 0.0.0.0 --port 8000
#   The container holds no token: each MCP client sends its own mcp:read token as
#   `Authorization: Bearer`, and every call reaches TruePPM as that client.
#   `--auth shared` (one TRUEPPM_API_TOKEN for every caller) is refused on a
#   non-loopback --host. Publish on the host loopback (`127.0.0.1:` prefix) or put
#   it behind a TLS-terminating ingress — tokens travel in a request header — and
#   name that hostname with `--allowed-host`. Host/Origin validation
#   (DNS-rebinding protection) is always on, even when binding 0.0.0.0. See
#   administration/mcp-server.md.

# ---------------------------------------------------------------------------
# Stage 1: builder — install the package into an isolated virtualenv
# ---------------------------------------------------------------------------
# CI overrides this with the GitLab Dependency Proxy prefix so dind builds
# don't pull Docker Hub anonymously (#4201); the default keeps local and
# release builds unchanged.
ARG DOCKERHUB_PREFIX=docker.io

FROM ${DOCKERHUB_PREFIX}/python:3.11-slim@sha256:07d4824036af339fa1b6ef769cc99d9c10a141769538b52b3b597c84f7a7b535 AS builder

# `apt-get upgrade` (not just `update`) so this layer carries the Debian
# security team's latest point-release patches even when the pinned
# `python:3.11-slim` digest above hasn't been rebuilt since the last CVE
# disclosure — the same rationale as the api image's equivalent comment
# (packages/api/Dockerfile), and the same bug class as #4335 (the web
# image's Alpine base had no upgrade step at all). This image installs no
# apt packages of its own (pure HTTP client, no build-essential/libpq-dev
# needed), so there is nothing to `apt-get install` here — just the
# upgrade and the list cleanup. Build-stage CVEs never ship (this stage is
# discarded), so this line matters only for the runtime stage below — kept
# here too so both stages patch identically.
RUN apt-get update -qq && \
    apt-get upgrade -y -qq && \
    rm -rf /var/lib/apt/lists/*

ENV VIRTUAL_ENV=/venv
RUN python -m venv "$VIRTUAL_ENV"
ENV PATH="$VIRTUAL_ENV/bin:$PATH"

# pip >= 26.2.2 (emSign CA incident, #4642): pip always trusts its OWN vendored
# certifi bundle and cannot be told otherwise, so any pip older than 26.2.2 still
# trusts the emSign roots that certifi dropped, whatever the OS trust store says.
# Install the wheel by direct URL with a hash so the upgrade does not depend on
# the bundle it is replacing. Keep this even once the base image ships a newer
# pip: it is the pin that makes the floor explicit. The runtime stage later
# uninstalls pip entirely; this protects the build-time fetches (uv, wheel).
RUN printf '%s\n' 'pip @ https://files.pythonhosted.org/packages/3f/06/3e4420302363fbb71be3c7f35ce042f54bfca330e3e66b3a2e3c4cca579f/pip-26.2.2-py3-none-any.whl --hash=sha256:fd7f4dfa8190e014013b9f08f3e973f4e4c26ffd179a204895533a7254813a70' > /tmp/pip-req.txt \
 && pip install --no-cache-dir --require-hashes -r /tmp/pip-req.txt \
 && rm /tmp/pip-req.txt
# Fail the build if the pin above ever stops taking effect (#4642).
RUN /venv/bin/python -c "import pip,sys; v=tuple(int(x) for x in pip.__version__.split('.')[:3]); sys.exit(0 if v>=(26,2,2) else 'pip %s < 26.2.2' % pip.__version__)"

# Patch the venv-seeded build tooling forward before installing so the published
# image scans clean (mirrors the api image hardening, #1388): 3.11's ensurepip
# seeds an old `wheel` that trips Trivy on CVE-2026-24049.
# --only-binary :all: keeps this a wheel-only install so no sdist setup script
# runs during the build (wheel ships a manylinux wheel, so the flag is safe here
# — unlike the local source install of /build/mcp below).
RUN pip install --only-binary :all: --no-cache-dir --upgrade "wheel>=0.46.2"

# `uv` is a build-only tool used below to resolve dependencies from the
# checked-in lockfile instead of `pip`'s live-PyPI resolution (#4184, same
# class as #4078 on the api image). It installs into this SAME venv (there is
# no separate build-tool venv) and this venv is copied wholesale into the
# runtime stage, so it is `pip uninstall`ed explicitly right after its last
# use below, before any runtime-stage COPY can pick it up. Pinned exact (not
# a floor) and matched to the api image's pin: `uv export`'s output shape is
# a build input, not a runtime dependency, so a version drift here should be
# a deliberate bump, not something that silently changes on the next
# `docker build`.
RUN pip install --only-binary :all: --no-cache-dir "uv==0.9.5"

# Resolve every runtime dependency from packages/mcp/uv.lock — the lock CI
# tested against — instead of a fresh `pip` resolution against whatever PyPI
# serves on the day of the build (same structural gap #4078 fixed for the api
# image, here for the smaller `mcp[cli]` / `httpx` / `cryptography` set).
# `trueppm-mcp` itself is excluded from the export (--no-emit-project): the
# LOCAL source copied in below is what must ship, not whatever version the
# lock happens to record.
#
# --require-hashes verifies every downloaded artifact against the hash uv
# recorded at lock time — the supply-chain hardening the previous unpinned
# `pip install` had no way to do. This requires every entry in the export to
# carry a hash, which holds here since the only hash-less member of the
# dependency graph (trueppm-mcp itself) is excluded above.
COPY pyproject.toml uv.lock /build/mcp-lock/
WORKDIR /build/mcp-lock
RUN uv export --frozen --no-dev --no-emit-project \
      -o /build/requirements.txt && \
    pip uninstall -y uv && \
    pip install --no-cache-dir --require-hashes -r /build/requirements.txt

# Install the mcp package itself. Its dependencies were all installed from
# the lock above, so --no-deps stops pip from re-resolving them against
# PyPI — the exact step that reopens the gap this fix closes if it is ever
# dropped.
COPY . /build/mcp
RUN pip install --no-cache-dir --no-deps /build/mcp

# Prove the image can actually boot before it ships: import the CLI entry
# point module (the console script's target, `trueppm_mcp.cli:main`), which
# transitively imports the server, client, and config modules and would fail
# the same way a live-PyPI-resolved dependency mismatch would (mirrors the
# api image's `django.setup()` boot smoke from #4078). Runs in every build —
# local `docker build` and any future CI job — not only a later automated
# gate, so a regression is caught at the earliest possible point.
RUN /venv/bin/python -c "import trueppm_mcp.cli; print('boot smoke: OK')"

# ---------------------------------------------------------------------------
# Stage 2: runtime — lean image with only the venv
# ---------------------------------------------------------------------------
FROM ${DOCKERHUB_PREFIX}/python:3.11-slim@sha256:07d4824036af339fa1b6ef769cc99d9c10a141769538b52b3b597c84f7a7b535 AS runtime

# See the matching comment in the builder stage above — this is the stage
# that actually ships, so this `upgrade` is the one that matters for a
# pre-publish Trivy gate (none exists for this image today, but the
# Dockerfile's own header documents `docker build ... packages/mcp/` as a
# supported self-host path, so an operator building it locally gets the
# same patch posture as the api/web images).
RUN apt-get update -qq && \
    apt-get upgrade -y -qq && \
    rm -rf /var/lib/apt/lists/*

COPY --from=builder /venv /venv

# Drop the Python build tools (pip/setuptools/wheel) from both the base image's
# system Python and the app venv: the server runs entirely from the venv console
# script and never invokes them at runtime, but Trivy scans them and fails the
# release on their fixable CVEs (mirrors the api image, #1388).
RUN python -m pip uninstall -y wheel setuptools pip \
 && /venv/bin/python -m pip uninstall -y wheel setuptools pip \
 && rm -f /usr/local/lib/python3.11/ensurepip/_bundled/*.whl
# The base image's ensurepip carries its own pip wheel (24.0 here, with the same
# vendored certifi); deleted so `python -m ensurepip` cannot resurrect an old pip (#4642).

# Non-root runtime user.
RUN useradd --uid 1000 --no-create-home --shell /sbin/nologin trueppm

ENV PATH="/venv/bin:$PATH"
WORKDIR /app
USER trueppm

# stdio by default; override CMD args for http/sse, e.g.
#   docker run -p 127.0.0.1:8000:8000 ... trueppm-mcp --transport http --host 0.0.0.0
ENTRYPOINT ["trueppm-mcp"]
