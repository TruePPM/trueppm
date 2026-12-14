#!/usr/bin/env bash
# scripts/doctor.sh — verify prerequisites for TruePPM development
#
# Usage: bash scripts/doctor.sh
#        make doctor

set -euo pipefail

PASS=0
FAIL=0

ok()   { local msg="$1"; echo "  [ok] $msg"; PASS=$((PASS + 1)); }
fail() { local msg="$1"; echo "  [!!] $msg"; FAIL=$((FAIL + 1)); }
info() { local msg="$1"; echo "       $msg"; }

check_version() {
  local name="$1" cmd="$2" min_major="$3" min_minor="${4:-0}"
  if ! command -v "$cmd" &>/dev/null; then
    fail "$name not found"
    return
  fi
  ok "$name installed"
}

echo ""
echo "TruePPM development environment check"
echo "======================================"
echo ""

# --- Required tools ---

check_version "Git" git 2 30
check_version "Docker" docker 24 0
check_version "Docker Compose" docker 24 0  # compose ships as `docker compose` in v2

if docker compose version &>/dev/null 2>&1; then
  ok "Docker Compose v2 (docker compose)"
else
  fail "Docker Compose v2 not available — run: docker compose version"
fi

check_version "Node.js" node 20 0
check_version "npm" npm 10 0
check_version "Python 3" python3 3 12

if python3 -c "import sys; assert sys.version_info >= (3,12)" 2>/dev/null; then
  ok "Python 3.12+"
else
  fail "Python 3.12+ required — found: $(python3 --version 2>&1)"
fi

check_version "glab (GitLab CLI)" glab 1 0

# --- Optional but recommended ---

echo ""
echo "Optional:"

if command -v pre-commit &>/dev/null; then
  ok "pre-commit installed"
else
  info "pre-commit not found — run: pip install pre-commit && pre-commit install"
fi

# Git hooks installed? (#5352, ported from macrodream/blueprint#500) Every type pre-commit installs,
# prepare-commit-msg included: a clone without it commits with no Claude-Session trailer, and
# `post-mr-cost.py --sweep` then cannot tie its MRs to a session. Optional like pre-commit itself.
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# shellcheck source=lib/git-hooks-dir.sh
. "$REPO_ROOT/scripts/lib/git-hooks-dir.sh"
MISSING_HOOKS="$(missing_git_hooks "$REPO_ROOT" | tr '\n' ' ')"
if [[ -z "$MISSING_HOOKS" ]]; then
  ok "git hooks installed"
else
  info "git hooks not installed: ${MISSING_HOOKS% } — run: make setup"
  if [[ -n "$(git config --global core.hooksPath 2>/dev/null || true)" ]]; then
    info "a global core.hooksPath is set; it takes precedence and pre-commit will not install under it (unset it: git config --global --unset core.hooksPath)"
  fi
fi

if command -v uv &>/dev/null; then
  ok "uv installed (fast Python package manager)"
else
  info "uv not found (optional) — https://docs.astral.sh/uv/"
fi

if command -v gitleaks &>/dev/null; then
  ok "gitleaks installed (pre-commit secret scan)"
else
  info "gitleaks not found — run: brew install gitleaks (CI enforces it regardless)"
fi

# --- Environment files ---

echo ""
echo "Config:"

if [[ -f "docker-compose.override.yml" ]]; then
  ok "docker-compose.override.yml present"
else
  info "No docker-compose.override.yml — copy from docker-compose.override.yml.example if needed"
fi

# --- Summary ---

echo ""
echo "======================================"
echo "  Pass: $PASS   Fail: $FAIL"
echo ""

if [[ $FAIL -gt 0 ]]; then
  echo "Fix the issues above, then re-run: make doctor"
  exit 1
else
  echo "All checks passed. Run 'docker compose up -d' to start the stack."
fi
