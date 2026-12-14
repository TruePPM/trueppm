# shellcheck shell=bash
# scripts/lib/git-hooks-dir.sh - where this clone's git hooks live, and which are missing
# (trueppm/trueppm#5352, ported from macrodream/blueprint#500).
#
# Hooks are installed by pre-commit (`make setup` -> scripts/setup-hooks.sh), one generated script per
# hook type listed in `default_install_hook_types` in .pre-commit-config.yaml. A clone that never ran
# `make setup` (a second laptop, a fresh clone) commits without the pre-commit checks and without the
# Claude-Session trailer, so `post-mr-cost.py --sweep` cannot tie its MRs to a session.
# Sourced by scripts/wt (`wt new` installs the missing hooks) and scripts/doctor.sh (reports them).

# The hooks directory of the clone at <repo-root> (core.hooksPath respected; a worktree resolves to the
# common dir's hooks), absolute, on stdout. Non-zero when git cannot say.
git_hooks_dir() { # <repo-root>
  local repo_root="$1" dir
  dir="$(git -C "$repo_root" rev-parse --git-path hooks 2>/dev/null)" || return 1
  [[ -n "$dir" ]] || return 1
  case "$dir" in
    /*) ;;
    *) dir="$repo_root/$dir" ;;
  esac
  printf '%s\n' "$dir"
}

# The hook types .pre-commit-config.yaml installs (its `default_install_hook_types` list), one per line.
precommit_hook_types() { # <repo-root>
  local cfg="$1/.pre-commit-config.yaml" line
  [[ -f "$cfg" ]] || return 0
  line="$(grep -m1 -E '^default_install_hook_types:' "$cfg" || true)"
  line="${line#*[}"
  line="${line%]*}"
  printf '%s\n' "$line" | tr ',' '\n' | tr -d '[:blank:]' | grep -E '^[a-z-]+$' || true
}

# Print, one per line, the hook types from precommit_hook_types that are not installed: no executable
# file of that name in the hooks directory, or one pre-commit did not write. Prints every type when
# the hooks directory cannot be resolved.
missing_git_hooks() { # <repo-root>
  local repo_root="$1" dst hook
  dst="$(git_hooks_dir "$repo_root")" || dst=""
  while IFS= read -r hook; do
    [[ -n "$hook" ]] || continue
    if [[ -z "$dst" || ! -x "$dst/$hook" ]] || ! grep -q "pre-commit" "$dst/$hook" 2>/dev/null; then
      printf '%s\n' "$hook"
    fi
  done < <(precommit_hook_types "$repo_root")
}
