#!/usr/bin/env bash
# scripts/release.sh — bump versions and cut a release commit + tag
#
# Usage:
#   Stable bumps:
#     ./scripts/release.sh patch            # 0.1.0 → 0.1.1
#     ./scripts/release.sh minor            # 0.1.0 → 0.2.0
#     ./scripts/release.sh major            # 0.1.0 → 1.0.0
#
#   Start a pre-release series (bumps the base version, resets to .1):
#     ./scripts/release.sh minor alpha      # 0.1.0 → 0.2.0-alpha.1
#     ./scripts/release.sh minor beta       # 0.1.0 → 0.2.0-beta.1
#     ./scripts/release.sh minor rc         # 0.1.0 → 0.2.0-rc.1
#
#   Increment within the current pre-release stage:
#     ./scripts/release.sh alpha            # 0.2.0-alpha.1 → 0.2.0-alpha.2
#     ./scripts/release.sh beta             # 0.2.0-alpha.2 → 0.2.0-beta.1  (promotes stage, resets to .1)
#     ./scripts/release.sh rc               # 0.2.0-beta.1  → 0.2.0-rc.1
#
#   Finalize a pre-release to stable:
#     ./scripts/release.sh release          # 0.2.0-rc.1 → 0.2.0
#
#   Explicit version (must be valid semver, pre-release suffixes allowed):
#     ./scripts/release.sh 1.0.0-rc.2
#     ./scripts/release.sh 1.0.0
#
# Confirmation gate:
#   Before any manifest is bumped, the computed version is shown as a
#   suggestion and you are asked to confirm it (Enter to accept), override it
#   inline by typing an explicit semver, or abort. Two immutable tags are cut
#   per release, so this is the last human gate. Pass -y/--yes (or set
#   RELEASE_ASSUME_YES=1) to accept the computed version non-interactively;
#   without it, a non-TTY run fails closed rather than auto-cutting a tag.
#
# No from-tag mode, on purpose (#3318):
#   Every bump above is computed off the CURRENT version on main. There is no
#   from-tag mode, so there is no way to cut 0.3.1 from v0.3.0-alpha.3 with a
#   cherry-picked fix — and if you are here during a security incident looking
#   for one, that is the answer, not a gap to work around. By default security
#   fixes are FIXED FORWARD: merged to main, shipped by the next release.
#
#   The trigger for cutting one out of band is whether the fix changes the
#   artifact a user on the latest tag is RUNNING — not its severity. A HIGH in
#   build tooling (a devDependency, a lockfile transitive under eslint/babel/
#   metro/Astro, anything only the docs site reaches) never entered the bundle
#   and needs no release; a MODERATE in shipped runtime code does. SECURITY.md
#   states this publicly; docs/maintainers/security-release-cadence.md carries
#   the rule, the edge cases, and the triage behind it.
#
#   A from-tag mode is the work that a requested 0.4.x patch, or the first
#   maintenance release, would need. SECURITY.md: maintenance releases may begin
#   with 0.5.0 if there is demand, and will begin with 0.8 at the latest.
#
# Early-promotion guard (#2824):
#   Cutting a tag runs scripts/remove-ships-in-callouts.sh --apply, which
#   deletes every "Ships in 0.X" / "Coming in 0.X" docs callout once 0.X sits
#   under the roadmap's "## Shipped" heading. Before any manifest is touched,
#   scripts/check-early-promotion.sh refuses an ALPHA cut against a version
#   that has already been promoted while its callouts are still live — the
#   early-promotion mistake, which is otherwise silent and destructive.
#   Override with --allow-early-promotion (or RELEASE_ALLOW_EARLY_PROMOTION=1)
#   when a version's promised maturity genuinely is alpha.
#
# CHANGELOG behaviour:
#   Every release — alpha/beta/rc and stable — rotates [Unreleased] into a dated
#   section, so the changelog the team ships always has a human-readable entry
#   for the tag (TruePPM ships its releases as alphas pre-1.0). The dated section
#   OPENS with a summary (the "main part" of the release): by default the prose
#   already written under [Unreleased] during the cycle, overridable with
#   --summary "<text>" or the RELEASE_SUMMARY env var. Pending changelog.d
#   fragments are assembled into the section first, and a fresh empty
#   [Unreleased] is left on top for the next cycle.
#
#   The standalone scheduler package ships its OWN changelog
#   (packages/scheduler/CHANGELOG.md, force-included into the PyPI wheel). Its
#   [Unreleased] section is hand-maintained during the cycle and rotated into a
#   dated [<PEP440>] section here too, via scripts/rotate-scheduler-changelog.sh,
#   so every scheduler-v<PEP440> tag publishes dated release notes (enforced by
#   the scheduler:build CI job). packages/mcp has no standalone changelog —
#   the root CHANGELOG.md is its release record — so nothing is rotated for it.
#
# Versioning note (two schemes, one release):
#   api + web carry the semver form (0.2.0-alpha.1); the scheduler and the MCP
#   server are PyPI packages and carry the PEP 440 form of the SAME version
#   (0.2.0a1). The canonical parse source is the API manifest (semver,
#   parser-compatible); the PyPI manifests are bumped via a semver→PEP 440
#   translation so they always match their `<pkg>-v<PEP440>` publish tags and
#   the CI version checks in scheduler:build / mcp:build. Three tags are
#   created: v<semver> (Docker/Helm publish), scheduler-v<PEP440> and
#   mcp-v<PEP440> (PyPI publishes).
#
#   packages/mcp/server.json (the MCP registry manifest) carries BOTH forms —
#   semver at the top level, PEP 440 under packages[0] — and both are bumped
#   here. mcp:build refuses to build if either has drifted from
#   packages/mcp/pyproject.toml.
#
# Enterprise note:
#   The enterprise repo has its own release script that pins to a specific
#   OSS tag (TRUEPPM_OSS_TAG) and bumps its own version independently.
#   Run this script first, push the tag, then run the enterprise release.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

die() { echo "error: $*" >&2; exit 1; }

# Parse x.y.z or x.y.z-pre.N into components.
# Sets: MAJOR MINOR PATCH PRE_STAGE PRE_NUM (empty if stable)
parse_version() {
  local v="${1#v}"
  # Split on '-' to separate core from pre-release
  local core="${v%%-*}"
  local pre=""
  [[ "$v" == *-* ]] && pre="${v#*-}"

  IFS='.' read -r MAJOR MINOR PATCH <<< "$core"
  if [[ -n "$pre" ]]; then
    PRE_STAGE="${pre%%.*}"
    PRE_NUM="${pre#*.}"
  else
    PRE_STAGE=""
    PRE_NUM=""
  fi
}

stage_rank() {
  local stage="$1"
  case "$stage" in
    alpha) echo 1 ;;
    beta)  echo 2 ;;
    rc)    echo 3 ;;
    *)     echo 0 ;;
  esac
}

# Translate a semver version to the PEP 440 form used by the scheduler PyPI
# package: 0.2.0-alpha.1 → 0.2.0a1, -beta.1 → b1, -rc.1 → rc1. Stable versions
# (no pre-release suffix) are identical in both schemes. Each suffix occurs at
# most once, so a single substitution per stage is sufficient.
to_pep440() {
  local v="$1"
  v="${v/-alpha./a}"
  v="${v/-beta./b}"
  v="${v/-rc./rc}"
  echo "$v"
}

validate_semver() {
  # Accepts x.y.z and x.y.z-(alpha|beta|rc).N
  local v="$1"
  [[ "$v" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9]+\.[0-9]+)?$ ]] \
    || die "'$v' is not a valid semver (expected x.y.z or x.y.z-alpha|beta|rc.N)"
}

# confirm_or_override_version SUGGESTED
# Last human gate before manifests are bumped and immutable tags are cut. The
# computed bump is a *suggestion*, not a mandate: show the operator what will be
# cut (version + both tags) and let them accept it (Enter), override it inline
# with an explicit semver, or abort. An override loops back so the operator
# re-confirms the new version and the tags it implies — a wrong stage or a
# stale base can't silently become a tag. Sets global NEW_VERSION to the result.
#
# Fails closed: with no TTY and no opt-in (--yes / RELEASE_ASSUME_YES=1) we
# refuse rather than auto-cut a tag nobody approved. Prompts go to stderr so a
# caller capturing stdout is unaffected.
confirm_or_override_version() {
  local suggested="$1"

  if [[ "$ASSUME_YES" == true ]]; then
    echo "Version confirmed via --yes: $CURRENT_VERSION → $suggested" >&2
    NEW_VERSION="$suggested"
    return
  fi

  if [[ ! -t 0 ]]; then
    die "No TTY to confirm the release version. Re-run with --yes (or RELEASE_ASSUME_YES=1) to accept the computed version ($suggested) non-interactively."
  fi

  local reply pep440
  while true; do
    pep440="$(to_pep440 "$suggested")"
    {
      echo ""
      echo "About to cut a release:"
      echo "  current : $CURRENT_VERSION"
      echo "  new     : $suggested   <- suggested"
      echo "  tags    : v${suggested}, scheduler-v${pep440}, mcp-v${pep440}"
    } >&2

    read -r -p "Enter to accept ${suggested}, type an explicit version to override, or 'q' to abort: " reply

    if [[ -z "$reply" ]]; then
      NEW_VERSION="$suggested"
      return
    fi
    case "$reply" in
      q|Q|quit|n|N) die "Aborted by operator — no release cut." ;;
    esac

    # Anything else is treated as an explicit version override. Re-validate and
    # loop so the resulting tags are shown and re-confirmed before we proceed.
    reply="${reply#v}"
    if [[ "$reply" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9]+\.[0-9]+)?$ ]]; then
      suggested="$reply"
    else
      echo "  '$reply' is not a valid semver (expected x.y.z or x.y.z-alpha|beta|rc.N) — try again." >&2
    fi
  done
}

# compute_new_version CURRENT BUMP [PRE_STAGE]
# BUMP: major | minor | patch | alpha | beta | rc | release | <explicit>
compute_new_version() {
  local current="$1"
  local bump="$2"
  local new_pre="${3:-}"  # only used when bump is major/minor/patch + pre

  parse_version "$current"

  case "$bump" in

    # --- stable bumps (no pre arg) ---
    major) echo "$((MAJOR + 1)).0.0" ;;
    minor) echo "${MAJOR}.$((MINOR + 1)).0" ;;
    patch) echo "${MAJOR}.${MINOR}.$((PATCH + 1))" ;;

    # --- start a pre-release series: bump base + set stage.1 ---
    # called when bump is major/minor/patch AND new_pre is set (handled externally)

    # --- pre-release stage commands ---
    alpha|beta|rc)
      local target_stage="$bump"
      if [[ -n "$PRE_STAGE" ]]; then
        # Already in a pre-release — either increment or promote
        local cur_rank; cur_rank="$(stage_rank "$PRE_STAGE")"
        local new_rank; new_rank="$(stage_rank "$target_stage")"
        if (( new_rank < cur_rank )); then
          die "Cannot move backwards from $PRE_STAGE to $target_stage"
        elif (( new_rank == cur_rank )); then
          # Same stage — increment the number
          echo "${MAJOR}.${MINOR}.${PATCH}-${PRE_STAGE}.$((PRE_NUM + 1))"
        else
          # Promote to a later stage — reset to .1
          echo "${MAJOR}.${MINOR}.${PATCH}-${target_stage}.1"
        fi
      else
        # On a stable version; bump minor and start alpha/beta/rc at .1
        echo "${MAJOR}.$((MINOR + 1)).0-${target_stage}.1"
      fi
      ;;

    # --- finalize pre-release to stable ---
    release)
      [[ -n "$PRE_STAGE" ]] || die "Current version $current is already stable; use patch/minor/major."
      echo "${MAJOR}.${MINOR}.${PATCH}"
      ;;

    # --- explicit version ---
    *)
      local explicit="${bump#v}"
      validate_semver "$explicit"
      echo "$explicit"
      ;;
  esac
}

# ---------------------------------------------------------------------------
# Pre-tag publish-gate preflight (api image Trivy scan)
# ---------------------------------------------------------------------------
#
# The api Docker image is Trivy-scanned ONLY in the tag-triggered api:publish
# job. A fixable HIGH/CRITICAL CVE therefore first surfaces AFTER a tag is cut —
# mid-release — which is the expensive failure mode that stranded both
# 0.3.0-alpha.1 and -alpha.2 (both failed *only* api:publish, on the base image's
# build-tool CVEs; #1388, #1391). Run the SAME build + scan here, before any
# manifest is bumped or tag created, and fail closed if the image would fail.
#
# Mirrors BOTH api:publish (amd64) and api:publish:arm64 exactly: same
# Dockerfile + build context (repo root), same
# `trivy image --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1`. Scans
# both architectures CI publishes, because #4245 showed they can disagree: at
# the 0.4.0-beta.6 cut, api:publish:arm64 failed a Trivy gate that api:publish
# (amd64) passed on the identical commit, since the two run on different
# runners with different Docker cache lifetimes. A preflight that only ever
# checked one architecture cannot catch that class of drift.
#
# The build for this host's NATIVE architecture is mandatory — die on either a
# build failure or a Trivy finding, same as before. The OTHER architecture
# runs under QEMU emulation and is best-effort: a BUILD failure there (e.g.
# `uv`'s amd64 binary segfaulting under QEMU on an arm64 Mac — confirmed
# reproducible in isolation, unrelated to any code change) only warns, since
# it is an emulation-layer problem this preflight cannot fix and CI's own
# dedicated per-architecture runners are unaffected by it. A Trivy FINDING on
# the emulated build still dies — that is a real CVE, not an emulation
# artifact, and ignoring it would silently narrow this preflight back down to
# one architecture.
#
# Prefer a host trivy; otherwise scan with the same pinned Trivy version the CI
# job installs, in a container. Keep TRIVY_VERSION in lockstep with the pin in
# .gitlab-ci.yml (.docker-publish-base).
#
# The web image is deliberately NOT scanned here: it has never failed the gate
# (its surface is the nginx base, and -alpha.1/-alpha.2 both passed web:publish),
# and its rolldown bundler has no working build path on an arm64 host — neither
# native (no arm64 binary) nor emulated (the amd64 binary faults under QEMU) — so
# building it locally would make this preflight unrunnable on the macOS release
# host for reasons unrelated to any release risk. CI's web:publish (native amd64)
# remains its authoritative Trivy gate.
#
# Opt out with RELEASE_SKIP_IMAGE_SCAN=1 (e.g. a host without Docker); the tag
# pipeline still runs the authoritative scan, so this is fast feedback, not the
# only gate.
TRIVY_VERSION="0.71.0"   # keep in lockstep with .gitlab-ci.yml .docker-publish-base

trivy_scan_tar() {
  # trivy_scan_tar <image-tar> — exit non-zero on a fixable HIGH/CRITICAL CVE,
  # using the exact severity/ignore flags the publish job uses.
  local tar="$1"
  if command -v trivy >/dev/null 2>&1; then
    trivy image --input "$tar" --no-progress --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1
  else
    docker run --rm -v "$tar:/scan/image.tar:ro" "aquasecurity/trivy:${TRIVY_VERSION}" \
      image --input /scan/image.tar --no-progress --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1
  fi
}

preflight_image_scan() {
  if [[ "${RELEASE_SKIP_IMAGE_SCAN:-0}" == "1" ]]; then
    echo "  ! Skipping pre-tag api image Trivy scan (RELEASE_SKIP_IMAGE_SCAN=1)." >&2
    echo "    The tag pipeline still scans; a CVE there fails the release AFTER the tag is cut." >&2
    return 0
  fi

  command -v docker >/dev/null 2>&1 || die \
"Docker is required for the pre-tag api image scan (mirrors the api:publish Trivy
   gate so a CVE can't strand a freshly-cut tag). Install Docker, or re-run with
   RELEASE_SKIP_IMAGE_SCAN=1 to bypass — the tag pipeline still scans."

  local scan_dir="${TMPDIR:-/tmp}/trueppm-release-preflight"
  rm -rf "$scan_dir"; mkdir -p "$scan_dir"

  echo "" >&2
  echo "Pre-tag publish-gate preflight: building + Trivy-scanning the api image" >&2
  echo "for BOTH architectures CI publishes (mirrors api:publish + api:publish:arm64," >&2
  echo "#4245 — they can disagree). Bypass: RELEASE_SKIP_IMAGE_SCAN=1." >&2

  # Host's native arch is the mandatory leg (real build, no emulation, no
  # excuse for a failure). The other arch runs under QEMU and is best-effort:
  # a build crash there only warns (emulation-layer problem, not a code
  # regression); a Trivy FINDING there still dies (a real CVE either way).
  local host_arch native_platform other_platform
  host_arch="$(uname -m)"
  case "$host_arch" in
    arm64|aarch64) native_platform="linux/arm64"; other_platform="linux/amd64" ;;
    *)             native_platform="linux/amd64"; other_platform="linux/arm64" ;;
  esac

  _preflight_scan_one() {
    # _preflight_scan_one <platform> <mandatory: 1|0>
    local platform="$1" mandatory="$2" tag_suffix tar_path
    tag_suffix="$(echo "$platform" | tr '/' '-')"
    tar_path="$scan_dir/api-image-${tag_suffix}.tar"

    echo "  • building api image (${platform}, context: repo root) ..." >&2
    # --no-cache: this runs on the developer's own persistent Docker daemon,
    # so a cache hit on the apt-get upgrade layer would silently skip the
    # same step the previous run didn't need — and Debian's security team
    # ships point-release patches between releases without this Dockerfile
    # changing. A cached layer proves nothing about CURRENT CVEs (#4245: the
    # 0.4.0-beta.6 cut's api:publish:arm64 job failed this exact way on a
    # persistent CI runner while the fresh-daemon amd64 leg passed).
    if ! docker build --no-cache --platform "$platform" -f packages/api/Dockerfile \
           -t "trueppm-api:release-preflight-${tag_suffix}" . ; then
      if [ "$mandatory" = "1" ]; then
        die "api image (${platform}) failed to build — fix the build before cutting a tag."
      else
        echo "  ! api image (${platform}) failed to build under QEMU emulation — treating" >&2
        echo "    as an environment problem, not a code regression (this platform's own" >&2
        echo "    dedicated CI runner builds it natively and is unaffected). Skipping its" >&2
        echo "    scan. If you need to verify this architecture locally, use a native" >&2
        echo "    ${platform} host." >&2
        return 0
      fi
    fi
    docker save "trueppm-api:release-preflight-${tag_suffix}" -o "$tar_path"
    echo "  • scanning api image (${platform}) ..." >&2
    trivy_scan_tar "$tar_path" || die \
"api image (${platform}) FAILED the Trivy gate (a fixable HIGH/CRITICAL CVE). This is
   exactly what would fail the matching publish job AFTER the tag is cut. Patch or
   remove the offending dependency in packages/api/Dockerfile and re-run.
   Bypass: RELEASE_SKIP_IMAGE_SCAN=1."
    echo "  ✓ api image (${platform}) passes the Trivy gate." >&2
  }

  _preflight_scan_one "$native_platform" 1
  _preflight_scan_one "$other_platform" 0

  rm -rf "$scan_dir"
  unset -f _preflight_scan_one
}

# ---------------------------------------------------------------------------
# Parse args
# ---------------------------------------------------------------------------

BUMP=""
PRE_ARG=""

# Strip the -y/--yes flag (also honored via RELEASE_ASSUME_YES=1) before the
# positional-arg count check, so it can appear in any position. No arrays —
# this script must run under macOS bash 3.2.
ASSUME_YES=false
[[ "${RELEASE_ASSUME_YES:-0}" == "1" ]] && ASSUME_YES=true
# Human-readable release summary captured from --summary "<text>" (space-safe:
# the value is read from the next "$@" element, which preserves embedded spaces,
# into its own variable rather than the space-joined REST). Env RELEASE_SUMMARY
# is the non-interactive fallback; the flag wins over it.
RELEASE_SUMMARY_ARG=""
EXPECT_SUMMARY=false
# Override for the early-promotion guard (#2824). Off by default: the guard
# only fires on an ALPHA cut against a version already promoted to the
# roadmap's "## Shipped" section with callouts still live, which is the
# early-promotion mistake. Passing this says the promotion is deliberate —
# i.e. this version's promised maturity genuinely IS alpha (the 0.1-0.3
# shape) — and accepts that the surviving callouts will be deleted.
ALLOW_EARLY_PROMOTION=false
[[ "${RELEASE_ALLOW_EARLY_PROMOTION:-0}" == "1" ]] && ALLOW_EARLY_PROMOTION=true
REST=""
for arg in "$@"; do
  if $EXPECT_SUMMARY; then RELEASE_SUMMARY_ARG="$arg"; EXPECT_SUMMARY=false; continue; fi
  case "$arg" in
    -y|--yes) ASSUME_YES=true ;;
    --allow-early-promotion) ALLOW_EARLY_PROMOTION=true ;;
    --summary) EXPECT_SUMMARY=true ;;
    *) REST="$REST $arg" ;;
  esac
done
# shellcheck disable=SC2086
set -- $REST

case $# in
  1) BUMP="$1" ;;
  2)
    BUMP="$1"
    PRE_ARG="$2"
    [[ "$PRE_ARG" =~ ^(alpha|beta|rc)$ ]] \
      || die "Second argument must be alpha, beta, or rc (got '$PRE_ARG')"
    [[ "$BUMP" =~ ^(major|minor|patch)$ ]] \
      || die "With a pre-release stage, first argument must be major, minor, or patch"
    ;;
  *)
    die "Usage: $0 <major|minor|patch|alpha|beta|rc|release|x.y.z> [alpha|beta|rc]"
    ;;
esac

# ---------------------------------------------------------------------------
# Guard: clean working tree on main
# ---------------------------------------------------------------------------

if ! git diff --quiet || ! git diff --cached --quiet; then
  die "Working tree is not clean. Commit or stash changes first."
fi

CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [[ "$CURRENT_BRANCH" != "main" ]]; then
  die "Releases must be cut from main (currently on '$CURRENT_BRANCH')."
fi

# ---------------------------------------------------------------------------
# Compute new version
# ---------------------------------------------------------------------------

# Canonical version source is the API manifest (semver form). The scheduler
# manifest is the same release in PEP 440 form (0.2.0a1) and would break the
# semver parser, so it must NOT be the parse source.
CURRENT_VERSION="$(sed -n 's/^version = "\(.*\)"/\1/p' packages/api/pyproject.toml | sed -n 1p)"

if [[ -n "$PRE_ARG" ]]; then
  # e.g. ./scripts/release.sh minor alpha → bump base version then add pre suffix
  parse_version "$CURRENT_VERSION"
  case "$BUMP" in
    major) BASE="$((MAJOR + 1)).0.0" ;;
    minor) BASE="${MAJOR}.$((MINOR + 1)).0" ;;
    patch) BASE="${MAJOR}.${MINOR}.$((PATCH + 1))" ;;
  esac
  NEW_VERSION="${BASE}-${PRE_ARG}.1"
else
  NEW_VERSION="$(compute_new_version "$CURRENT_VERSION" "$BUMP")"
fi

validate_semver "$NEW_VERSION"

# Human gate: confirm or override the computed version before anything is
# written. May reassign NEW_VERSION (override path), so everything below —
# IS_PRERELEASE, the tags, the existence checks — derives from the confirmed
# value, not the originally-computed one.
confirm_or_override_version "$NEW_VERSION"
validate_semver "$NEW_VERSION"

IS_PRERELEASE=false
[[ "$NEW_VERSION" == *-* ]] && IS_PRERELEASE=true

echo "Releasing: $CURRENT_VERSION → $NEW_VERSION"
$IS_PRERELEASE && echo "  (pre-release)"

# ---------------------------------------------------------------------------
# Early-promotion guard (#2824)
# ---------------------------------------------------------------------------
#
# The callout removal further down (see "Remove stale 'Ships in 0.X' callouts")
# keys entirely on ONE hand edit: whether "0.X" sits under the roadmap's
# "## Shipped" heading. Nothing used to state when that edit is correct, so the
# whole safety net was an undocumented judgment call — and getting it wrong is
# silent and destructive. Promote 0.4 early to cut an alpha and this script
# deletes every 0.4 callout in the docs tree (131 blocks across 78 pages as
# measured on 2026-08-30) inside the release commit, publishing unshipped
# features as available. check-version-status.sh then PASSES, because it
# polices the reverse direction. Nothing downstream catches it.
#
# The rule (.claude/rules/docs.md "Version-status tense", roadmap "## Shipped" header):
# 0.X is promoted when the release line reaches the maturity that version
# promises — for 0.4, the first `beta` tag — and alpha prereleases on the way
# to that milestone do not promote it. The guard enforces the alpha half of
# that, which is the rung the 0.1/0.2/0.3 precedent teaches people to get
# wrong. Beta/rc/stable cuts against a promoted roadmap are the CORRECT state
# and are deliberately not gated — see the script header for why gating them
# too would turn the override into a rubber stamp.
#
# Runs BEFORE preflight_image_scan and before any manifest is bumped, so
# firing it costs nothing and leaves the tree untouched.
if [[ "$ALLOW_EARLY_PROMOTION" == true ]]; then
  echo "  ! Skipping the early-promotion guard (--allow-early-promotion)." >&2
  echo "    Any surviving 'Ships in'/'Coming in' callouts for this version WILL be deleted." >&2
else
  set +e
  bash scripts/check-early-promotion.sh "$NEW_VERSION"
  EARLY_PROMOTION_STATUS=$?
  set -e
  case "$EARLY_PROMOTION_STATUS" in
    0) ;;
    2) die "Refusing to cut v${NEW_VERSION} — see above. Demote the roadmap entry, or re-run with --allow-early-promotion." ;;
    *) die "scripts/check-early-promotion.sh failed (exit $EARLY_PROMOTION_STATUS) — fix before releasing." ;;
  esac
fi

TODAY="$(date +%Y-%m-%d)"
TAG="v${NEW_VERSION}"
# The scheduler PyPI publish job triggers on scheduler-v<PEP440> and string-
# matches the tag against the scheduler manifest, so this tag must use the
# PEP 440 form (scheduler-v0.2.0a1, not scheduler-v0.2.0-alpha.1).
SCHEDULER_TAG="scheduler-v$(to_pep440 "$NEW_VERSION")"
# Same contract for the MCP server (#2809): mcp:publish triggers on
# mcp-v<PEP440> and string-matches the tag against packages/mcp/pyproject.toml.
MCP_TAG="mcp-v$(to_pep440 "$NEW_VERSION")"

grep -qxF "$TAG" <<<"$(git tag)" && die "Tag $TAG already exists."
grep -qxF "$SCHEDULER_TAG" <<<"$(git tag)" && die "Tag $SCHEDULER_TAG already exists."
grep -qxF "$MCP_TAG" <<<"$(git tag)" && die "Tag $MCP_TAG already exists."

# The local list is not the source of truth for what is PUBLISHED (#4061): a
# deleted local tag makes it answer "no" for a live version. Ask origin and
# PyPI too, before anything is modified. Exit 1 = published, 2 = could not tell
# (fails closed).
bash scripts/release-unpublished-guard.sh "$NEW_VERSION" \
  || die "Refusing to cut v${NEW_VERSION} — see above. Once published, the next cut is the next version; there is no re-cut."

# ---------------------------------------------------------------------------
# Release summary — resolved BEFORE anything is modified
# ---------------------------------------------------------------------------
#
# The dated CHANGELOG section opens with a summary, which release:create
# publishes on the GitLab Release page. Resolving it here rather than at
# rotation time means a missing summary aborts on a clean tree, not after the
# manifests, lockfiles and changelog.d/ have already been rewritten. Fragment
# assembly appends below the [Unreleased] prose, so it cannot change the default.
#
# Precedence: --summary flag > RELEASE_SUMMARY env > [Unreleased] prose. The
# "_Nothing yet._" placeholder is not prose (release-default-summary.py drops
# it), so an untouched [Unreleased] fails closed instead of publishing it.
# On a TTY (and not --yes) the default is shown for confirmation; Enter accepts
# it, or a typed line replaces it.

CHANGELOG="CHANGELOG.md"
DEFAULT_SUMMARY="$(python3 scripts/release-default-summary.py "$CHANGELOG")"
RELEASE_SUMMARY="${RELEASE_SUMMARY_ARG:-${RELEASE_SUMMARY:-}}"
if [[ -z "$RELEASE_SUMMARY" ]]; then
  RELEASE_SUMMARY="$DEFAULT_SUMMARY"
  if [[ "$ASSUME_YES" != true && -t 0 && -n "$DEFAULT_SUMMARY" ]]; then
    {
      echo ""
      echo "Release summary (opens the $NEW_VERSION changelog section):"
      echo "----------------------------------------------------------"
      echo "$DEFAULT_SUMMARY"
      echo "----------------------------------------------------------"
    } >&2
    read -r -p "Enter to accept this summary, or type a one-line replacement: " reply
    [[ -n "$reply" ]] && RELEASE_SUMMARY="$reply"
  fi
fi

if [[ -z "$(echo "$RELEASE_SUMMARY" | tr -d '[:space:]')" ]]; then
  die "No release summary. Write a summary paragraph under [Unreleased] in $CHANGELOG, pass --summary \"\$(cat <file>)\", or set RELEASE_SUMMARY."
fi

# Build + Trivy-scan the api and web images BEFORE bumping manifests or cutting a
# tag, so a fixable image CVE aborts the release cleanly here rather than failing
# api:publish / web:publish after the tag is already pushed (#1391). The working
# tree is still clean at this point; the version bump only rewrites version
# strings, never dependencies, so the pre-bump image's CVE posture is identical
# to the tagged one.
preflight_image_scan

# ---------------------------------------------------------------------------
# Bump versions in manifests
# ---------------------------------------------------------------------------

# Semver form (api + web) and PEP 440 form (scheduler) of both the current and
# the new version. The scheduler is anchored on its own PEP 440 string, not the
# semver one, so its sed actually matches.
CURRENT_ESCAPED="${CURRENT_VERSION//./\\.}"
CURRENT_PEP440="$(to_pep440 "$CURRENT_VERSION")"
NEW_PEP440="$(to_pep440 "$NEW_VERSION")"
CURRENT_PEP440_ESCAPED="${CURRENT_PEP440//./\\.}"

# Bump one manifest, then VERIFY the new version actually landed. A silent
# sed no-op — the manifest's current version not matching what we expected —
# is the failure mode that left web stranded at 0.1 while api/scheduler moved
# to 0.2. Fail loudly with the drift instead of committing a half-bumped tree.
bump_manifest() {
  local file="$1" sed_expr="$2" verify="$3"
  sed -i.bak "$sed_expr" "$file" && rm "${file}.bak"
  grep -qF "$verify" "$file" || die \
"Failed to bump $file to $NEW_VERSION.
   Expected its current version to be '$CURRENT_VERSION' (scheduler: '$CURRENT_PEP440').
   The manifests have drifted out of lockstep — reconcile them before releasing."
}

bump_manifest packages/scheduler/pyproject.toml \
  "s/^version = \"${CURRENT_PEP440_ESCAPED}\"/version = \"${NEW_PEP440}\"/" \
  "version = \"${NEW_PEP440}\""

# CITATION.cff is the file GitLab/GitHub render as "Cite this repository" and the
# one a Zenodo archive snapshots, so its version and release date move with the
# tag (#3857). tests/test_public_surface.py gates the same fields.
bump_manifest packages/scheduler/CITATION.cff \
  "s/^version: ${CURRENT_PEP440_ESCAPED}\$/version: ${NEW_PEP440}/" \
  "version: ${NEW_PEP440}"
bump_manifest packages/scheduler/CITATION.cff \
  "s/^date-released: .*/date-released: ${TODAY}/" \
  "date-released: ${TODAY}"

# The MCP server is the second PyPI package (#2809) and takes the PEP 440 form,
# same as the scheduler. Its version lives in three places that must move
# together: the manifest and BOTH version fields in server.json. The uv.lock
# self-entry is refreshed by the `uv lock` below.
#
# packages/mcp/src/trueppm_mcp/__init__.py is DELIBERATELY NOT bumped here.
# Before #3878's audit it was — but 4d688251d switched __version__ to read
# importlib.metadata.version("trueppm-mcp") at import time (matching
# trueppm_scheduler's and trueppm_api's own __init__.py, neither of which is
# in this list either), so the file no longer contains a `__version__ = "…"`
# literal for the sed below to match. A bump_manifest call left in place here
# would `die` on every release with a "manifests have drifted out of lockstep"
# message that has nothing to do with drift — the file is correct precisely
# because it does NOT change.
bump_manifest packages/mcp/pyproject.toml \
  "s/^version = \"${CURRENT_PEP440_ESCAPED}\"/version = \"${NEW_PEP440}\"/" \
  "version = \"${NEW_PEP440}\""

# server.json's top-level "version" is the registry manifest's own semver
# version; the nested packages[].version is the PyPI (PEP 440) one. Both are
# anchored on their leading whitespace so the two substitutions cannot cross
# over onto each other's line.
bump_manifest packages/mcp/server.json \
  "s/^  \"version\": \"${CURRENT_ESCAPED}\",/  \"version\": \"${NEW_VERSION}\",/" \
  "\"version\": \"${NEW_VERSION}\""

bump_manifest packages/mcp/server.json \
  "s/^      \"version\": \"${CURRENT_PEP440_ESCAPED}\",/      \"version\": \"${NEW_PEP440}\",/" \
  "\"version\": \"${NEW_PEP440}\""

bump_manifest packages/api/pyproject.toml \
  "s/^version = \"${CURRENT_ESCAPED}\"/version = \"${NEW_VERSION}\"/" \
  "version = \"${NEW_VERSION}\""

# The API's trueppm-scheduler range (#4080). The API imports scheduler symbols
# that only exist in the scheduler tagged beside it, so the floor has to follow
# the scheduler - but it cannot follow it HERE: the api lock resolves the
# scheduler from PyPI, the release-unpublished guard has already proven
# $NEW_PEP440 is not there, and it publishes only after this commit's main
# pipeline is green (tag:wait-for-main). A floor of $NEW_PEP440 could never lock.
# So the floor moves to the release being left (published) and the CEILING to
# the release being cut: at a minor boundary (0.4.x -> 0.5.0a1) a `<0.5` ceiling
# would exclude the scheduler this very commit ships - the api image pip-installs
# the in-tree scheduler and then the api, so pip would resolve it back onto 0.4,
# and the published wheel's immutable Requires-Dist could never co-install with
# its own scheduler. check-api-scheduler-lock.sh tolerates the lock trailing one
# line on exactly this commit; the raise to $NEW_PEP440 lands right after the
# scheduler publishes (release skill, Step 4).
#
# Before the CI_API_TAG restamp below on purpose: packages/api/pyproject.toml is
# one of that digest's inputs, so a rewrite after it leaves the tag stale and
# reds api:ci-api-tag on the release commit.
bash scripts/bump-api-scheduler-floor.sh "$CURRENT_PEP440" "$NEW_PEP440" \
  || die "Failed to set the API's trueppm-scheduler range"

bump_manifest packages/web/package.json \
  "s/\"version\": \"${CURRENT_ESCAPED}\"/\"version\": \"${NEW_VERSION}\"/" \
  "\"version\": \"${NEW_VERSION}\""

# packages/mobile is DELIBERATELY ABSENT from this list and must stay absent
# until a native app ships (none is scheduled: native mobile left the roadmap in
# #3834; it was once #1599 / roadmap 0.6). It is a scaffold with
# no native projects, no test suite, and nothing to publish, so a release version
# on it is a claim the package cannot back. It carried "0.4.0-beta.1" from
# 2026-07-18 to 2026-09-04 — not from here, but from a hand-run manifest bump
# (913ec927d) that swept it in beside api/web — and every reader of
# packages/mobile/package.json took it for a beta artifact (#3367). It sits at
# 0.0.0. Do not add it back "for consistency"; see packages/mobile/README.md.

# The Rust/WASM engine carries the SAME semver string as api/web (#2602). It is
# one semantic artifact held in CI conformance with the Python engine, so the
# version has to name which semantics you get — a reader must be able to tell
# that trueppm-wasm-scheduler and trueppm-scheduler implement the same CPM rules.
# It sat at 0.1.0 through three releases because it was never in this list; that
# is the drift this entry closes. Cargo takes the semver form directly (it is the
# same grammar), so no PEP 440 translation is needed.
bump_manifest packages/wasm-scheduler/Cargo.toml \
  "s/^version = \"${CURRENT_ESCAPED}\"/version = \"${NEW_VERSION}\"/" \
  "version = \"${NEW_VERSION}\""

# Cargo.lock records the local crate's own version under its self-entry, exactly
# as uv.lock does (#1389) — bumping the manifest without it leaves the lock
# claiming the previous version. Done with a range-scoped sed rather than by
# shelling out to cargo, deliberately: a release must not require a Rust
# toolchain on the release machine, and the self-entry's version carries no
# dependency-resolution semantics, so rewriting that one line cannot change what
# resolves. The range anchors on the package's `name =` line so a dependency that
# happens to share the current version string can never be rewritten instead.
bump_manifest packages/wasm-scheduler/Cargo.lock \
  "/^name = \"trueppm-wasm-scheduler\"$/,/^version = / s/^version = \"${CURRENT_ESCAPED}\"/version = \"${NEW_VERSION}\"/" \
  "version = \"${NEW_VERSION}\""

# The Helm chart moves with the release, in BOTH fields (#3907). `appVersion` is
# not decoration: trueppm.imageTag defaults to `v<appVersion>`, and the release
# pipeline publishes images only under the tag it was cut from, so a chart whose
# appVersion lags the tag points a stock `helm install` at an image that does not
# exist (ImagePullBackOff on the migrate initContainer). `version` is the OCI tag
# helm:publish pushes under — left fixed it made every beta overwrite the last and
# the stable 0.4.0 overwrite them all, so a beta chart could not be pinned. Both
# take the semver form: helm accepts pre-release SemVer, and `-beta.N` is a valid
# OCI tag. The sed anchors on column 0 so the subcharts' indented `version:` lines
# under `dependencies:` can never be matched.
bump_manifest packages/helm/Chart.yaml \
  "s/^version: ${CURRENT_ESCAPED}\$/version: ${NEW_VERSION}/" \
  "version: ${NEW_VERSION}"

bump_manifest packages/helm/Chart.yaml \
  "s/^appVersion: \"${CURRENT_ESCAPED}\"\$/appVersion: \"${NEW_VERSION}\"/" \
  "appVersion: \"${NEW_VERSION}\""

echo "  Bumped manifests to $NEW_VERSION (scheduler PyPI: $NEW_PEP440)"

# .env.example pins the image version a new install runs, so it moves on stable
# cuts only: a pre-release must never become the documented default.
# scripts/check-env-example-version.sh compares it with CHANGELOG.md.
if [[ "$IS_PRERELEASE" != true ]]; then
  bump_manifest .env.example "s/^APP_VERSION=.*/APP_VERSION=${NEW_VERSION}/" "APP_VERSION=${NEW_VERSION}"
fi

# The package READMEs pin the release they document (`trueppm-scheduler==X`) and
# are the PyPI long descriptions, but they are not manifests, so the bumps above
# never touched them. Left at the previous release they fail packages/scheduler's
# TestReleaseMetadataConsistency, which reds main at the release commit and holds
# every tag-gated publish job (0.4.0-beta.4).
bash scripts/bump-readme-pins.sh \
  "$CURRENT_PEP440" "$NEW_PEP440" "$CURRENT_VERSION" "$NEW_VERSION" \
  || die "Failed to bump the README version pins — see the error above."

# Restamp CI_API_TAG, which the bumps above have ALREADY invalidated (#4022).
#
# scripts/check-ci-api-tag.sh digests four files into that tag:
# .gitlab/ci-images/api.Dockerfile plus the api, scheduler and mcp
# pyproject.toml files. Three of the four were just rewritten, so by this line
# the digest has moved and the value declared in .gitlab-ci.yml is stale. Nothing
# else in this script touches .gitlab-ci.yml, which is why every release commit
# up to now has carried a stale tag.
#
# Left stale it does not merely lag, it cancels the release. api:ci-api-tag
# carries no allow_failure, so main goes red AT the release commit;
# wait-for-main-pipeline.sh counts "failed" as terminal and exits 1 rather than
# waiting; and helm:publish, scheduler:publish and api:publish:pypi all declare
# `needs: tag:wait-for-main`. The tag would publish NOTHING — no chart, no
# images, no PyPI — which is a forced re-cut, not a retry. Beta.3's release
# commit (e887781b7) carried exactly this one-line fix by hand; this is that
# hand-patch automated so the next cut does not depend on someone remembering.
#
# Deliberately NOT solved by dropping the version lines from the digest. That
# digest is conservative on purpose: under a fixed :py3.11 tag and
# if-not-present pulls on self-hosted runners, three different cached images ran
# the SAME commit and api:type-check reported 41 mypy errors under one and none
# under the other two (#3275). Narrowing it to dodge this bookkeeping would
# trade a correctness gate for convenience — the bookkeeping is what belongs
# here instead.
NEW_CI_API_TAG="$(bash scripts/check-ci-api-tag.sh --print-expected)" || die \
  "Failed to compute the expected CI_API_TAG after the manifest bump."
[ -n "$NEW_CI_API_TAG" ] || die \
  "scripts/check-ci-api-tag.sh --print-expected produced an empty tag."
sed -i.bak "s/^\(  CI_API_TAG: \).*\$/\1\"${NEW_CI_API_TAG}\"/" .gitlab-ci.yml \
  && rm .gitlab-ci.yml.bak
grep -qF "CI_API_TAG: \"${NEW_CI_API_TAG}\"" .gitlab-ci.yml || die \
  "Failed to write CI_API_TAG into .gitlab-ci.yml.
   Expected a line matching '  CI_API_TAG: \"...\"' under the top-level variables block."
# Ask the gate itself rather than trusting the sed — this is the exact check
# api:ci-api-tag runs on the release commit, so a pass here is the same evidence.
bash scripts/check-ci-api-tag.sh >/dev/null || die \
  "CI_API_TAG is still stale after restamping — scripts/check-ci-api-tag.sh disagrees.
   Releasing now would red main and hold every publish job (#4022)."
echo "  Bumped CI_API_TAG to $NEW_CI_API_TAG"

# ci-scheduler is stamped from scheduler.Dockerfile + the scheduler pyproject,
# which the manifest bump above just rewrote — same staleness, same fix (#4791).
NEW_CI_SCHEDULER_TAG="$(bash scripts/release-restamp-ci-image-tag.sh scheduler)" || die \
  "Failed to restamp CI_SCHEDULER_TAG after the manifest bump (#4791) - see the error above."
echo "  Bumped CI_SCHEDULER_TAG to $NEW_CI_SCHEDULER_TAG"

# Re-lock after bumping the Python manifests. Each uv.lock records the project's
# own version under its self-entry, so a manifest bump without a re-lock leaves
# the lock claiming the previous version and turns the post-tag main pipeline red
# via api:uv-lock-check / scheduler:uv-lock-check (uv lock --check is --locked
# semantics) — that was #1389. Dependency constraints are untouched here, so each
# `uv lock` changes only the `version = ` line under the package's own entry.
command -v uv >/dev/null 2>&1 || die \
  "uv not found — required to regenerate uv.lock after the version bump.
   Install uv (https://docs.astral.sh/uv/) and retry."
( cd packages/scheduler && uv lock ) || die "Failed to regenerate packages/scheduler/uv.lock"
# The api lock resolves trueppm-scheduler from PyPI, so it stays on the published
# floor set above; the post-publish raise moves it (#4080, release skill Step 4).
( cd packages/api && uv lock ) || die "Failed to regenerate packages/api/uv.lock"
# packages/mcp joined the re-lock list with mcp:build (#2809): its SBOM step
# runs `uv sync --frozen`, which hard-fails on a lock whose self-entry still
# claims the previous version, and mcp:uv-lock-check would go red on main.
( cd packages/mcp && uv lock ) || die "Failed to regenerate packages/mcp/uv.lock"
echo "  Regenerated uv.lock for scheduler, api, and mcp"

# Regenerate the OpenAPI schema so its info.version matches the tag.
#
# SPECTACULAR_SETTINGS["VERSION"] used to be a literal that this script rewrote
# by sed at tag time — which meant it was correct only at the moment of a
# release and drifted for the whole cycle after it. It read "0.3.0" against a
# 0.4.0-beta.1 package, so every generated client and schema consumer was told
# the wrong version (#2605). It is now derived from TRUEPPM_VERSION, so there is
# nothing left to bump here.
#
# TRUEPPM_VERSION is passed explicitly rather than relying on the default: that
# default reads *installed* package metadata, and the pyproject bump above has
# not been re-installed into the venv at this point, so a bare regenerate would
# emit the previous version. The env var is the same knob an operator uses to
# override the reported build identity.
#
# The suffix is no longer stripped. The schema used to claim "0.2.0" for
# 0.2.0-alpha.1; a pre-release schema now says so, because a consumer generating
# a client deserves to know it is building against a beta.
TRUEPPM_VERSION="$NEW_PEP440" bash scripts/export-openapi.sh
echo "  Regenerated docs/api/openapi.json at info.version $NEW_PEP440"

# Refresh the venv's editable install of trueppm-api so its installed metadata
# reports the new version. The regenerate above sidesteps the stale metadata with
# TRUEPPM_VERSION, but `make pre-push`'s schema-check (which runs on the push of
# the release commit) does not: it regenerates from installed metadata, sees the
# previous version, and blocks the push over a one-line version diff. Only
# trueppm-api is reinstalled, --no-deps, so no other package in a shared venv is
# repointed. Best effort: a missing venv only means the push hook may need the
# same command run by hand.
API_VENV_PY="packages/api/.venv/bin/python"
if [ -x "$API_VENV_PY" ]; then
  # An editable install must run this repo's own build backend, so --no-build /
  # --only-binary cannot apply; the source is the checkout being released.
  if uv pip install --python "$API_VENV_PY" --no-deps -e packages/api -q; then # NOSONAR
    echo "  Refreshed the venv's trueppm-api install to $NEW_PEP440"
  else
    echo "  WARN: could not refresh the venv's trueppm-api install; before pushing run:" \
         "uv pip install --python $API_VENV_PY --no-deps -e packages/api" >&2
  fi
else
  echo "  WARN: $API_VENV_PY not found; make pre-push's schema-check may report a stale" \
       "version until trueppm-api is reinstalled in the venv you push from." >&2
fi

# ---------------------------------------------------------------------------
# CHANGELOG rotation (every release — alpha/beta/rc and stable)
# ---------------------------------------------------------------------------
#
# Rotate [Unreleased] into a dated section that OPENS with a human-readable
# summary (the "main part" of the release), so the changelog reads as prose, not
# just a bullet dump. Pending changelog.d fragments are assembled into the
# section first. The summary defaults to the prose already written under
# [Unreleased] during the cycle and is overridable with --summary / RELEASE_SUMMARY.

# Assemble any pending changelog fragments into [Unreleased] before rotating.
bash scripts/assemble-changelog.sh

if ! grep -q "## \[Unreleased\]" "$CHANGELOG"; then
  die "$CHANGELOG has no [Unreleased] section — add release notes before releasing."
fi

UNRELEASED_CONTENT="$(awk '/^## \[Unreleased\]/{found=1; next} found && /^## \[/{exit} found{print}' "$CHANGELOG")"
if [[ -z "$(echo "$UNRELEASED_CONTENT" | tr -d '[:space:]')" ]]; then
  die "$CHANGELOG [Unreleased] section is empty — add release notes before releasing."
fi

# RELEASE_SUMMARY was resolved (and validated) before any manifest was touched.

# Rotate: replace [Unreleased] and its prose with a fresh empty [Unreleased] and
# a dated section that opens with the summary; the assembled ### categories follow.
RELEASE_SUMMARY="$RELEASE_SUMMARY" NEW_VERSION="$NEW_VERSION" TODAY="$TODAY" \
python3 - "$CHANGELOG" <<'PY'
import os, sys

path = sys.argv[1]
version = os.environ["NEW_VERSION"]
today = os.environ["TODAY"]
summary = os.environ["RELEASE_SUMMARY"].strip("\n")

lines = open(path).read().split("\n")
out, i, n = [], 0, len(lines)
while i < n:
    if lines[i].strip() == "## [Unreleased]":
        # Skip the old prose (up to the first ### category or next ## [ heading);
        # it is being lifted into the dated section as the summary.
        j = i + 1
        while j < n and not lines[j].startswith("### ") and not lines[j].startswith("## ["):
            j += 1
        out += [
            "## [Unreleased]", "",
            "_Nothing yet._", "",
            f"## [{version}] — {today}", "",
            *summary.split("\n"), "",
        ]
        i = j
        continue
    out.append(lines[i])
    i += 1

# Collapse any 2+ consecutive blank lines to a single blank.
cleaned, blank = [], False
for l in out:
    b = (l.strip() == "")
    if b and blank:
        continue
    cleaned.append(l)
    blank = b
open(path, "w").write("\n".join(cleaned).rstrip("\n") + "\n")
PY

echo "  Updated CHANGELOG.md: [Unreleased] → [$NEW_VERSION] — $TODAY (with summary)"

# Rotate the standalone scheduler package CHANGELOG too, so the PyPI wheel ships
# a dated release-notes section for this tag rather than a perpetual [Unreleased].
# It carries the PEP 440 version + scheduler-v<PEP440> compare links, so it is a
# separate rotation from the root (semver) CHANGELOG above.
bash scripts/rotate-scheduler-changelog.sh "$NEW_PEP440" "$CURRENT_PEP440" "$TODAY"

# ---------------------------------------------------------------------------
# Remove stale "Ships in 0.X" / "Coming in 0.X" docs callouts (#2694)
# ---------------------------------------------------------------------------
#
# Once a version is promoted to the roadmap's "## Shipped" section, every
# :::note[Ships in 0.X] / :::caution[Ships in 0.X] / "Coming in 0.X" callout
# for that version documents something that is no longer true — the same
# misinformation the version-status gate polices, in the other direction
# (.claude/rules/docs.md "Version-status tense": delete the callout once 0.X ships). 57
# such callouts across 44 pages made that a release-day chore easy to skip
# (#2694), so it runs here instead of by hand.
#
# Scoped to MAJOR.MINOR (the roadmap's "### 0.X" grain): a plain "Ships in 0.4"
# callout is removed at whichever tag first finds 0.4 promoted. A feature that
# is not in that tag names its target in full ("Ships in 0.4.0-beta.2") and is
# kept until --release reaches it (#3229).
# scripts/remove-ships-in-callouts.sh's own
# safety gate refuses (exit 2) unless "0.4" already appears under the
# roadmap's "## Shipped" heading, which is a human docs edit this version
# bump does not imply — so on every pre-1.0 alpha/beta/rc cut before that
# promotion, this call is an expected, harmless no-op, not a release
# blocker. Only a non-refusal failure (bad invocation, missing roadmap)
# aborts the release.
parse_version "$NEW_VERSION"
ROADMAP_MM="${MAJOR}.${MINOR}"
set +e
bash scripts/remove-ships-in-callouts.sh "$ROADMAP_MM" --apply --release "$NEW_VERSION"
CALLOUT_STATUS=$?
set -e
case "$CALLOUT_STATUS" in
  0) echo "  Removed stale 'Ships in $ROADMAP_MM' / 'Coming in $ROADMAP_MM' docs callouts" ;;
  2) echo "  Skipped callout removal — $ROADMAP_MM is not yet in the roadmap's '## Shipped' section" ;;
  *) die "scripts/remove-ships-in-callouts.sh failed (exit $CALLOUT_STATUS) — fix before releasing." ;;
esac

# Prove the tree is release-consistent BEFORE it becomes a commit. This is the
# scheduler's own metadata contract (pyproject version == README pin == top
# CHANGELOG heading == trove classifier), which is exactly what scheduler:test
# runs on the release commit. Catching it here costs a failed local run; catching
# it after the push cost a red main and a tag that could not be pushed. Skipped,
# loudly, when there is no venv to run it in.
if [ -x "$API_VENV_PY" ]; then
  ( cd packages/scheduler \
    && "../../$API_VENV_PY" -m pytest tests/test_public_surface.py \
         -k TestReleaseMetadataConsistency -q -p no:cacheprovider ) || die \
"The scheduler's release-metadata test fails on the bumped tree.
   Something that names the released version was not bumped (a README pin, the
   CHANGELOG heading, a classifier). Fix it, then reset and re-run:
   git reset --hard origin/main && git tag -d $TAG $SCHEDULER_TAG $MCP_TAG"
  echo "  Scheduler release-metadata test passes on the bumped tree"
else
  echo "  WARN: skipped the scheduler release-metadata test (no $API_VENV_PY)." \
       "Run it before pushing: cd packages/scheduler && pytest tests/test_public_surface.py -k Metadata" >&2
fi

# ---------------------------------------------------------------------------
# Commit and tag
# ---------------------------------------------------------------------------

# Stage the bumped manifests, both rotated CHANGELOGs, and the regenerated
# schema — plus changelog.d/ itself, so the fragment deletions that
# assemble-changelog.sh just made (it consumes each fragment into [Unreleased]
# and rm's it) are committed WITH the release. Without changelog.d/ here those
# deletions stay unstaged, leaving the tag pointing at a tree that still carries
# already-consumed fragments — a dangling diff on top of every release (#1386).
# Also stage the docs tree: remove-ships-in-callouts.sh above may have deleted
# stale "Ships in 0.X" callouts in --apply mode, and those edits belong in the
# same release commit, not left dangling unstaged (#2694). The sweep also
# re-records the swept pages in the declaration baseline.
git add \
  .gitlab-ci.yml \
  .env.example \
  packages/scheduler/pyproject.toml \
  packages/scheduler/uv.lock \
  packages/scheduler/CHANGELOG.md \
  packages/scheduler/CITATION.cff \
  packages/scheduler/README.md \
  packages/api/README.md \
  packages/mcp/README.md \
  packages/mcp/pyproject.toml \
  packages/mcp/uv.lock \
  packages/mcp/server.json \
  packages/api/pyproject.toml \
  packages/api/uv.lock \
  packages/web/package.json \
  packages/wasm-scheduler/Cargo.toml \
  packages/wasm-scheduler/Cargo.lock \
  packages/helm/Chart.yaml \
  packages/api/src/trueppm_api/settings/base.py \
  docs/api/openapi.json \
  packages/website/src/content/docs \
  packages/website/docs-declaration-baseline.txt \
  CHANGELOG.md \
  changelog.d

git commit -m "chore(release): bump version to ${NEW_VERSION}

Automated release commit. See CHANGELOG.md for details."

# Refuse to tag a tree the release commit did not capture. A file the script
# bumps but the `git add` list above misses (CITATION.cff, #5332) would
# otherwise ride out of the cut unstaged and the tag would disagree with it.
# Tracked files only: an unrelated untracked scratch file is not a bump.
bash scripts/release-assert-clean-tree.sh || die "Refusing to tag: the release commit left tracked files uncommitted (see above)."

git tag -a "$TAG" -m "Release $TAG"
git tag -a "$SCHEDULER_TAG" -m "Release trueppm-scheduler ${NEW_PEP440}"
git tag -a "$MCP_TAG" -m "Release trueppm-mcp ${NEW_PEP440}"

echo ""
echo "Done. Created commit and tags $TAG, $SCHEDULER_TAG, $MCP_TAG."
echo ""
echo "Next steps:"
echo "  git push origin main $TAG          # triggers Docker + Helm publish"
echo "  git push origin $SCHEDULER_TAG     # triggers trueppm-scheduler PyPI publish"
echo "  git push origin $MCP_TAG           # triggers trueppm-mcp PyPI publish"
echo ""
echo "  # Once trueppm-scheduler $NEW_PEP440 is on PyPI, raise the api's floor and lock"
echo "  # in a chore/ MR (release skill, Step 4) - at a minor boundary every commit after"
echo "  # this one fails lint:api-scheduler-lock until it lands:"
echo "  #   bash scripts/bump-api-scheduler-floor.sh $NEW_PEP440"
echo "  #   (cd packages/api && uv lock --upgrade-package trueppm-scheduler)"
echo "  #   + restamp CI_API_TAG (bash scripts/check-ci-api-tag.sh --print-expected)"
echo "  #     and CI_SCHEDULER_TAG (… --image scheduler --print-expected)"
echo ""
echo "  # First mcp-v* tag only: the PyPI Trusted Publisher for 'trueppm-mcp' must"
echo "  # already exist (GitLab / trueppm / trueppm / .gitlab-ci.yml / environment"
echo "  # 'pypi-mcp'). Without it mcp:publish fails closed at the mint-token step."
echo ""
echo "  # mcp:registry-publish lists trueppm-mcp $NEW_PEP440 on the official MCP registry"
echo "  # after mcp:publish (#4682). It needs the protected, masked CI/CD variable"
echo "  # MCP_REGISTRY_PRIVATE_KEY (environment 'mcp-registry'); without it the job"
echo "  # fails closed. Confirm the listing:"
echo "  #   https://registry.modelcontextprotocol.io/v0/servers?search=com.trueppm"
if ! $IS_PRERELEASE; then
  echo "  # Then run the enterprise release script pinned to $TAG"
fi
