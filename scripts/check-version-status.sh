#!/usr/bin/env bash
# Version-status tense gate (#807).
#
# A version-anchored past/present-tense claim in the docs ("shipped in 0.X",
# "added in 0.X", "landed in 0.X", "In 0.X the Y is …") may only reference a
# version that has actually shipped. If it references a version that is still
# Underway or Planned, a reader will hunt for behavior that does not exist yet.
# This is a user-facing accuracy bug (the 2026-05-28 "0.2 shipped" regression),
# so it fails the pipeline.
#
# Single source of truth for shipped-vs-unshipped is the roadmap's "## Shipped"
# section in:
#   packages/website/src/content/docs/overview/roadmap.md
# Every "### 0.X" header under "## Shipped" (and above "## Underway") is a
# shipped version. Anything else (Underway / Planned) is unshipped.
#
# Scope is the docs tree plus the repo-root files named in EXTRA_SCAN_DEFAULT
# below — today that is README.md alone (#3996).
#
# Exemptions (per the .claude/rules/docs.md "Version-status tense" rule):
#   - overview/roadmap.md itself — it is the source and legitimately describes
#     Underway / Planned versions.
#   - docs/adr/** — ADRs are design-decision artifacts; forward-tense
#     statements like "0.X will ship Y" are correct there.
#   - <docs>/X.Y/** — a frozen docs version (scripts/cut-docs-version.mjs). It
#     says what was true at its tag, so every check here would misread it. The
#     declaration baseline does not list its pages either: DECLARATION_DIRS are
#     directories of the live tree. `cut-docs-version.mjs --check` guards it.
#
# Future-tense claims about unshipped versions are fine and must NOT be flagged
# ("ships in 0.X", "lands in 0.X", "planned for 0.X", "In 0.X the Y *will* Z").
# The matcher targets only past/present-tense anchors and skips any line whose
# anchor is qualified by a future-tense modal ("will", "plans to", etc.).
#
# Exit codes:
#   0  no violations
#   1  a past/present-tense claim references an unshipped version, or
#      future-tense prose ("lands with the 0.X beta", "0.X will add") names a
#      shipped one (#4058; opt out per line with a `tense-ok` marker)
#   2  invocation / setup error (e.g. roadmap missing)
#
# Modes:
#   bash scripts/check-version-status.sh                  # scan the docs tree
#   bash scripts/check-version-status.sh --self-test      # synthesize fixtures, assert
#   bash scripts/check-version-status.sh --update-baseline # re-record the declaration
#                                                          # baseline (#2846, below)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# shellcheck source-path=SCRIPTDIR source=lib/git-ignored.sh
. "$(cd "$(dirname "$0")" && pwd)/lib/git-ignored.sh"
ROADMAP_DEFAULT="packages/website/src/content/docs/overview/roadmap.md"
DOCS_ROOT_DEFAULT="packages/website/src/content/docs"
BASELINE_DEFAULT="packages/website/docs-declaration-baseline.txt"
SIDEBAR_DEFAULT="packages/website/astro.config.mjs"
FWD_WAIVERS_DEFAULT="packages/website/docs-forward-tense-waivers.txt"

# Files outside docs_root that the tense and stale-currency scans must still
# reach, relative to REPO_ROOT (#3996).
#
# The .claude/rules/docs.md rule has always said the version-status discipline applies to
# "any file under packages/website/src/content/docs/ (and README.md)", but this
# script only ever walked the docs tree — so README was in scope by policy and
# out of scope by implementation. `remove-ships-in-callouts.sh` already knew
# that, and lists every README line naming the release for the release
# operator to rewrite by hand — but a warning printed at release time is not a
# gate. #3996 is what the gap cost: multi-arch moved from 0.5 into 0.4, four
# docs pages were corrected in the same window, and README kept saying arm64
# was deferred to 0.5 on a green pipeline.
#
# Only the tense, pairing and stale-currency scans apply to these files. The
# declaration-coverage ratchet and the sidebar-badge pairing are Starlight
# mechanisms — front matter and astro.config.mjs entries — and a repo-root
# markdown file has neither; demanding `documentedFor` on README would be
# ceremony, not a question anyone can answer.
#
# A listed file that does not exist is skipped silently, so this stays a list
# of opt-ins rather than a hard dependency on any one path.
EXTRA_SCAN_DEFAULT="README.md"

# Directories whose pages describe *user-visible product behavior*, and are
# therefore the ones a self-hoster reads as "what my install does". These are
# the only trees the declaration-coverage ratchet below applies to; the
# remaining explanation trees (architecture/, contributing/) describe design,
# not features.
#
# `overview/` was excluded on the same reasoning until #2893, and that was the
# wrong call for one specific reason: overview/ holds roadmap.md, the document
# this whole gate treats as its source of truth, alongside marketing-adjacent
# pages that make concrete product claims a self-hoster reads as "what my
# install does" (the identity-provider list on sso-is-not-enterprise.md, for
# one). A guard that derives correctness from an oracle it cannot itself see
# inherits the oracle's errors silently.
#
# `guides/` joined at #3336 for the same reason. The eight persona guides are
# the adoption funnel's landing pages: each one carries a runnable
# `load_sample_project` walkthrough with sign-in steps and per-step product
# claims, and each states what does and does not exist today. #3336 was exactly
# the failure this ratchet exists to make noisy — every guide told the reader to
# sign in with logins the loader had stopped creating, and nothing in the
# pipeline said a word.
# `architecture/` joined at #4074 on the same "explains design, not features"
# argument #2893 rejected for overview/: those pages state concrete behavior a
# self-hoster reads as what their install does (auth flows, RBAC roles, sync and
# WebSocket protocol, seed data), and the tense scan alone cannot see undeclared
# unreleased behavior.
DECLARATION_DIRS="features administration getting-started overview guides architecture"

# Individual pages that sit at the docs root rather than in a tree, and so are
# invisible to the directory walk above, but describe user-visible product
# behavior exactly as the DECLARATION_DIRS pages do. Relative to docs_root.
#
# the-story.md is the eight-step narrative walkthrough: it makes concrete,
# version-anchored product claims and ships a runnable `load_sample_project`
# setup with sign-in instructions, so a self-hoster reads it as "what my install
# does" — the same test that put overview/ in scope at #2893. index.mdx (the
# docs homepage) joined at #4074: it is the highest-traffic claim surface, and
# its feature cards and hero copy are exactly where an unreleased capability
# would be advertised in plain present tense. Its sibling root pages stay
# deliberately out: about.md (company background) and license.md (licensing
# terms) make no behavior claims a release can falsify.
DECLARATION_EXTRA_PAGES="the-story.md index.mdx"

# Pages under DECLARATION_DIRS that the ratchet deliberately never asks about,
# relative to docs_root.
#
# roadmap.md is the source of truth, not a page derived from it: it describes
# Underway and Planned versions in every section by design, so `documentedFor`
# is meaningless on it and a hash entry would mean re-baselining on every
# roadmap edit — pure ceremony with no question behind it. It is already exempt
# from the tense scan above for the same reason.
DECLARATION_EXEMPT="overview/roadmap.md"

# Trees whose sidebar entries must mirror the page's own `documentedFor` as a
# version badge (#2908). A declaration + banner tells a reader the page is
# unreleased only AFTER they open it; the navigation that sent them there said
# nothing. Getting Started is the top of the adoption funnel — six of its eight
# pages declare 0.4 — so it is where a reader pays the most for that silence.
#
# Scoped to getting-started/ by decision (maintainer, 2026-12-29, #3032):
# features/ and administration/ stay unbadged, because badging every unreleased
# page would be noise; a badge only reads as "this one is different" while few
# entries carry it. Do not widen this list without a new decision. The reverse
# check below (a badge naming a shipped version, or one whose page declares
# nothing) runs over EVERY sidebar entry regardless of this list.
BADGE_DIRS="getting-started"

# Portable sha256 of a file's contents. alpine/busybox has sha256sum; macOS has
# shasum only.
file_hash() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# Does this page declare `documentedFor:` in its front matter?
page_declares() {
  [ -n "$(sed -n '1,/^---[[:space:]]*$/{ /^documentedFor:/p; }' "$1" 2>/dev/null)" ]
}

# What a `documentedFor` value or a callout target may look like: 0.X, or a full
# release target (#3229).
VERSION_TARGET_RE='^[0-9]+\.[0-9]+(\.[0-9]+(-(alpha|beta|rc)\.[0-9]+)?)?$'

# The front matter's `documentedFor` value as written: unquoted, without a
# trailing comment. Reading only a leading version-shaped prefix took
# "0.5-beta.2" for 0.5, which turns over at the first tag of 0.5 (#3229).
declared_value() {
  sed -n '1,/^---[[:space:]]*$/{ /^documentedFor:/p; }' "$1" 2>/dev/null \
    | sed -n 1p \
    | sed -E -e 's/^documentedFor:[[:space:]]*//' -e 's/[[:space:]]+#.*$//' \
      -e 's/[[:space:]]+$//' -e "s/^[\"']//" -e "s/[\"']$//"
}

# Every behavior page under DECLARATION_DIRS plus DECLARATION_EXTRA_PAGES,
# relative to docs_root, sorted, minus DECLARATION_EXEMPT.
declaration_pages() {
  local docs_root="$1" d rel p
  {
    for d in $DECLARATION_DIRS; do
      [ -d "$docs_root/$d" ] || continue
      find "$docs_root/$d" -type f \( -name '*.md' -o -name '*.mdx' \) 2>/dev/null \
        | drop_ignored_lines
    done
    # Root-level pages are named one by one rather than globbed: the point is to
    # opt specific behavior pages in, not to sweep the docs root.
    for p in $DECLARATION_EXTRA_PAGES; do
      [ -f "$docs_root/$p" ] || continue
      printf '%s\n' "$docs_root/$p" | drop_ignored_lines
    done
  } | sed "s#^$docs_root/##" | sort | while IFS= read -r rel; do
    [ -z "$rel" ] && continue
    case " $DECLARATION_EXEMPT " in
      *" $rel "*) continue ;;
    esac
    printf '%s\n' "$rel"
  done
}

# Extract the set of shipped major.minor versions from the roadmap's
# "## Shipped" section. Reads "### 0.X" headers until the next "## " heading.
# Uses sed to slice the section (portable across BSD/busybox awk, neither of
# which supports the gawk 3-arg match()), then grep to pull the version token.
shipped_versions() {
  local roadmap="$1"
  sed -n '/^## Shipped[[:space:]]*$/,/^## /p' "$roadmap" \
    | grep -E '^###[[:space:]]+[0-9]+\.[0-9]+' \
    | sed -E 's/^###[[:space:]]+([0-9]+\.[0-9]+).*/\1/' \
    | sed -n 1,100p
}

# Compare two "X.Y" versions. Echoes 1 if $1 > $2, else 0.
version_gt() {
  local a="$1" b="$2"
  local a_maj="${a%%.*}" a_min="${a##*.}"
  local b_maj="${b%%.*}" b_min="${b##*.}"
  if [ "$a_maj" -gt "$b_maj" ]; then echo 1; return; fi
  if [ "$a_maj" -lt "$b_maj" ]; then echo 0; return; fi
  if [ "$a_min" -gt "$b_min" ]; then echo 1; else echo 0; fi
}

# Is a declared version still unreleased? `X.Y` above the highest shipped, or a
# full target (#3229) that no tag at or past it has released yet. This is the rule
# mask_pending_targets applies to a callout, so a declaration, its banner and its
# badge turn over on the same tag. With no tags a full target counts as pending.
is_pending() { # is_pending <declared> <highest X.Y> <newest tag>; prints 1 or 0
  local v="$1" highest="$2" newest="$3" xy
  xy="$(cut -d. -f1,2 <<<"${v%%-*}")"
  if [ "$(version_gt "$xy" "$highest")" = "1" ]; then echo 1; return; fi
  case "$v" in *.*.*) ;; *) echo 0; return ;; esac
  [ -z "$newest" ] && { echo 1; return; }
  # newest_tag keeps the first of two equal tags, so equality is ruled out first.
  if [ "${newest#v}" != "$v" ] && [ "$(printf '%s\n' "v$v" "$newest" | newest_tag)" = "v$v" ]; then
    echo 1
  else
    echo 0
  fi
}

# Read tag names on stdin, print the newest one (#4106). `sort -V` is wrong for
# prereleases (it puts beta.10 before beta.4 only by luck and ranks rc below
# stable inconsistently), so the order is explicit: X.Y.Z first, then a stable
# release outranks any prerelease of the same X.Y.Z, then alpha < beta < rc,
# then the numeric N of `-kind.N`. Non-matching names are ignored.
newest_tag() {
  python3 -c '
import re, sys
pat = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$")
kind = {"alpha": 0, "beta": 1, "rc": 2}
best, best_key = "", None
for line in sys.stdin:
    tag = line.strip()
    m = pat.match(tag)
    if not m:
        continue
    major, minor, patch = int(m[1]), int(m[2]), int(m[3])
    if m[4]:
        key = (major, minor, patch, 0, kind[m[4]], int(m[5]))
    else:
        key = (major, minor, patch, 1, 0, 0)
    if best_key is None or key > best_key:
        best, best_key = tag, key
print(best)
'
}

# Print a file with every not-yet-released full target hidden (#3229):
# "Ships in 0.5.0-beta.2" on a shipped 0.5 is held by
# remove-ships-in-callouts.sh until that tag exists, so it is not stale yet.
# A target at or below the newest tag is left as is, and so fails. With no tags
# the target cannot be judged and is treated as pending, as the pinned-latest
# check is skipped. Targets on an unshipped 0.X are left for the pairing check.
mask_pending_targets() { # mask_pending_targets <file> <highest X.Y> <newest tag>
  if ! grep -qE '[0-9]+\.[0-9]+\.[0-9]+' "$1"; then
    cat "$1"
    return
  fi
  python3 - "$1" "$2" "$3" <<'PYEOF'
import re, sys

path, highest, newest = sys.argv[1:]


def release_key(v):
    core, _, pre = v.lstrip("v").partition("-")
    key = [int(x) for x in core.split(".")]
    if not pre:
        return (*key, 1, 0, 0)
    kind, num = pre.split(".")
    return (*key, 0, {"alpha": 0, "beta": 1, "rc": 2}[kind], int(num))


hi = [int(x) for x in highest.split(".")]


def mask(m):
    key = release_key(m[2])
    pending = list(key[:2]) <= hi and (not newest or key > release_key(newest))
    return m[1] + " in a later release" if pending else m[0]


text = open(path, encoding="utf-8").read()
sys.stdout.write(re.sub(
    r"\b(ship(?:s|ping)?|com(?:e|es|ing)|land(?:s|ing)?|chang(?:e|es|ing))\s+in\s+"
    r"(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)",
    mask, text, flags=re.I,
))
PYEOF
}

# Emit one "<sentence>" line per forward-modal sentence in a file (#4727).
#
# The #4058 patterns above need the modal ("will") to sit directly beside the
# version: "0.4 will add", "planned for 0.4". Real prose puts words between them
# — "From 0.4, a run will be recorded", "lifts in 0.4 (... monte_carlo() will
# honor ...)" — and 0.4 sat on five such sentences on a green pipeline.
#
# So this works per sentence: a sentence that names a SHIPPED version (<=
# highest) and carries `will`/`won't`, with no unshipped version in it, is
# forward-tense about a release that is out. A sentence that also names an
# unshipped version ("0.4 shipped X; 0.5 will add Y") is left alone — the modal
# may belong to the unshipped half. Sentence, not line: a hard-wrapped
# paragraph has no per-line meaning.
#
# What this deliberately cannot see: a `will` sentence that names NO version
# ("The history will be available at:"). Scoping by section or neighbor was
# measured across the tree (74-114 hits, the large majority generic "you will
# see" prose) and rejected as noise; those must be caught in review. Opt out per
# line with `tense-ok`, as for the #4058 patterns.
forward_modal_hits() { # forward_modal_hits <file> <highest-shipped X.Y>
  python3 - "$1" "$2" <<'PYEOF'
import re, sys

path, highest = sys.argv[1], sys.argv[2]
hi = int(highest.split(".")[1])  # the regex below only matches 0.X
text = open(path, encoding="utf-8").read()
text = re.sub(r"\A---\n.*?\n---\n", "", text, flags=re.S)
text = re.sub(r"```.*?```", "", text, flags=re.S)
text = text.replace("*", "")
ver = re.compile(r"(?<![\d.])0\.(\d+)(?!\d|\.\d)")
modal = re.compile(r"\b(will|won['’]t)\b", re.I)
item = re.compile(r"^\s*([-+]|\d+\.|\|)")
past_before = re.compile(
    r"\b(shipped|added|introduced|released|landed|new|also|upgrading|upgrade)"
    r"\s+((in|with|to)\s+)?(the\s+)?$",
    re.I,
)
past_after = re.compile(
    r"(['\u2019]s\b|\s+(froze|shipped|added|introduced|landed|removed|made)\b)",
    re.I,
)

units = []
for para in re.split(r"\n\s*\n", text):
    cur = []
    for line in para.split("\n"):
        if item.match(line) and cur:
            units.append(" ".join(cur))
            cur = []
        cur.append(line.strip())
    units.append(" ".join(cur))

for unit in units:
    if "tense-ok" in unit:
        continue
    for sent in re.split(r"(?<=[.!?:;])\s+(?=[A-Z`(\[<|])", unit):
        if not modal.search(sent):
            continue
        nums, forward = [], False
        for m in ver.finditer(sent):
            nums.append(int(m.group(1)))
            before, after = sent[: m.start()], sent[m.end():]
            # Past-framed mentions ("added in 0.4", "(also 0.3)", "upgrading
            # to 0.4", "0.3 froze", "0.4's") say nothing about the modal.
            if past_before.search(before) or past_after.match(after):
                continue
            forward = True
        if not forward or any(n > hi for n in nums):
            continue
        print(re.sub(r"\s+", " ", sent).strip())
PYEOF
}

# ── Declaration coverage ratchet (#2846) ────────────────────────────────────
#
# The pairing check below is only armed on a page that DECLARES documentedFor.
# A page that documents an unreleased feature and declares nothing is invisible
# to it — the script's own comment says so. That residual hole is not
# theoretical: it produced #807, then #2608 (four pages, fixed 2026-07-30), then
# #2846 on features/board.md and features/interface.md seventeen days later. The
# pages got fixed each time; nothing ever asked the author the question.
#
# No regex can read prose and decide whether it describes shipped behavior — so
# this does not try. It makes *omission* loud instead of silent, by ratchet:
#
#   A page under DECLARATION_DIRS either declares `documentedFor`, or its exact
#   current contents are recorded in packages/website/docs-declaration-baseline.txt.
#
# Editing a non-declaring page changes its hash, which fails the gate until the
# author either declares the version the page documents, or re-baselines with
# `--update-baseline` — an explicit, one-line, reviewable statement in the diff
# that says "I checked; this edit documents nothing that is unreleased".
#
# Be clear about what this buys and what it does not. It cannot stop a wrong
# answer: `--update-baseline` is one command, and an author who rubber-stamps it
# gets exactly the outcome we have today. What it removes is the *silence* —
# under the old gate, adding four paragraphs of unreleased behavior to board.md
# produced no signal at any point in the pipeline. The seeded baseline is
# explicitly a grandfathered snapshot, NOT a review: nobody has verified that
# the pages in it describe only shipped behavior, and the file must not be read
# as if somebody had. It arms on the next edit to each of them.
#
# Sets RATCHET_VIOLATIONS. Returns 0 normally, 2 on a setup error (missing
# baseline file) — a count and an invocation error must not share an exit code.
RATCHET_VIOLATIONS=0
declaration_ratchet() {
  local docs_root="$1" baseline="$2"
  local viol=0 rel want have
  RATCHET_VIOLATIONS=0

  if [ ! -f "$baseline" ]; then
    echo "ERROR: declaration baseline not found at: $baseline" >&2
    echo "       Regenerate it with: bash scripts/check-version-status.sh --update-baseline" >&2
    return 2
  fi

  while IFS= read -r rel; do
    [ -z "$rel" ] && continue
    have="$(awk -v p="$rel" '$1==p{print $2}' "$baseline" | sed -n 1p)"
    if page_declares "$docs_root/$rel"; then
      # A declaring page is governed by the pairing check above; a leftover
      # baseline line for it would rot into a permanent allowlist entry.
      if [ -n "$have" ]; then
        echo "VIOLATION: $rel declares documentedFor but still has a baseline entry" >&2
        echo "    Drop its line from $baseline (or run --update-baseline)." >&2
        viol=$((viol + 1))
      fi
      continue
    fi
    want="$(file_hash "$docs_root/$rel")"
    if [ -z "$have" ]; then
      echo "VIOLATION: $rel has no \"documentedFor\" and no declaration baseline entry" >&2
      echo "    Every page under: $DECLARATION_DIRS describes what a reader's install does." >&2
      echo "    Declare the version it documents, or record it with --update-baseline." >&2
      viol=$((viol + 1))
    elif [ "$have" != "$want" ]; then
      echo "VIOLATION: $rel changed and does not declare \"documentedFor\"" >&2
      echo "    If this edit documents behavior that is NOT in the latest release, add" >&2
      echo "      documentedFor: \"0.X\"   plus a :::note[Ships in 0.X] callout." >&2
      echo "    If it documents only shipped behavior, re-record it:" >&2
      echo "      bash scripts/check-version-status.sh --update-baseline" >&2
      viol=$((viol + 1))
    fi
  done <<< "$(declaration_pages "$docs_root")"

  # A baseline line whose page is gone is dead weight that hides nothing but
  # makes the file harder to trust.
  while IFS= read -r rel; do
    [ -z "$rel" ] && continue
    if [ ! -f "$docs_root/$rel" ]; then
      echo "VIOLATION: $baseline lists $rel, which no longer exists" >&2
      viol=$((viol + 1))
    fi
  done <<< "$(awk 'NF && $1 !~ /^#/ {print $1}' "$baseline")"

  RATCHET_VIOLATIONS="$viol"
  return 0
}

# Rewrite the baseline from the current tree. Deliberately a separate, explicit
# invocation: the one-line diff it produces is the whole signal.
update_baseline() {
  local docs_root="$1" baseline="$2" rel
  {
    echo "# Declaration-coverage baseline (#2846) — see scripts/check-version-status.sh."
    echo "#"
    echo "# Pages under: $DECLARATION_DIRS that carry NO \"documentedFor\" front-matter key,"
    echo "# plus these docs-root behavior pages: $DECLARATION_EXTRA_PAGES"
    echo "# (exempt: $DECLARATION_EXEMPT — the source of truth, not a page derived from it)"
    echo "# with the sha256 of the contents they had when they were last recorded here."
    echo "# Editing one of these pages breaks its hash and fails docs:version-accuracy"
    echo "# until the author either declares the version the page documents or re-runs"
    echo "#   bash scripts/check-version-status.sh --update-baseline"
    echo "#"
    echo "# This file is a GRANDFATHERED SNAPSHOT, not a review. No one has verified that"
    echo "# these pages describe only shipped behavior. Its purpose is to arm the gate on"
    echo "# the NEXT edit to each of them. A page leaves this file for good the moment it"
    echo "# declares documentedFor."
    echo "#"
    echo "# Exception: these entries were reviewed against the v0.4.0 tag on 2026-12-14"
    echo "# (#3759), as of that date; a later re-record is not a new review:"
    echo "#   administration/{attachment-policy,beat-liveness}; features/{daily-standup,"
    echo "#   estimation-poker,flow-analytics,plan-sprint,retrospective,sprint-burndown,"
    echo "#   subtasks,settings/project-team}; overview/{data-model,how-this-was-built,"
    echo "#   principles}."
    echo "#"
    echo "# Regenerate, never hand-edit."
    while IFS= read -r rel; do
      [ -z "$rel" ] && continue
      page_declares "$docs_root/$rel" && continue
      printf '%s %s\n' "$rel" "$(file_hash "$docs_root/$rel")"
    done <<< "$(declaration_pages "$docs_root")"
  } > "$baseline"
  echo "Wrote $(awk 'NF && $1 !~ /^#/' "$baseline" | wc -l | tr -d ' ') baseline entries to $baseline"
}

# Emit "<slug><TAB><badge-version-or-empty>" for every sidebar entry in an
# Astro/Starlight config. Written in python because the association is
# structural, not textual: a badge belongs to the object that directly contains
# its slug, and a `{ text, variant }` badge nests braces inside that object. A
# line-oriented grep cannot tell that nesting from a sibling entry, and would
# silently pair a slug with the next entry's badge.
sidebar_entries() {
  python3 - "$1" <<'PYEOF'
import re, sys

src = open(sys.argv[1], encoding="utf-8").read()

# Object extents, skipping string literals and comments so a brace inside
# either never moves the depth.
spans, stack, i, n = [], [], 0, len(src)
while i < n:
    c = src[i]
    if c in "\"'`":
        q, i = c, i + 1
        while i < n:
            if src[i] == "\\":
                i += 2
                continue
            if src[i] == q:
                break
            i += 1
        i += 1
        continue
    if c == "/" and i + 1 < n and src[i + 1] == "/":
        j = src.find("\n", i)
        i = n if j < 0 else j
        continue
    if c == "/" and i + 1 < n and src[i + 1] == "*":
        j = src.find("*/", i)
        i = n if j < 0 else j + 2
        continue
    if c == "{":
        stack.append(i)
    elif c == "}" and stack:
        spans.append((stack.pop(), i))
    i += 1


def innermost(pos):
    """The tightest object span containing pos, or None."""
    best = None
    for s, e in spans:
        if s < pos < e and (best is None or s > best[0]):
            best = (s, e)
    return best


# A badge is claimed by the object that directly contains its key.
badges = {}
for m in re.finditer(r"\bbadge\s*:", src):
    owner = innermost(m.start())
    if owner is None:
        continue
    # The whole version-like token, so "0.5-beta.2" stays itself and disagrees with
    # a page declaring 0.5 instead of being read as its prefix (#3229).
    ver = re.search(r"0\.[0-9]+(?:[A-Za-z0-9.-]*[A-Za-z0-9-])?", src[m.end() : m.end() + 200])
    badges.setdefault(owner, ver.group(0) if ver else "?")

for m in re.finditer(r"""\bslug\s*:\s*["'`]([^"'`]+)["'`]""", src):
    owner = innermost(m.start())
    print("%s\t%s" % (m.group(1), badges.get(owner, "") if owner else ""))
PYEOF
}

# Sidebar badge pairing (#2908). Both directions, for the same reason the
# documentedFor/callout pairing runs both ways: a badge that never appears and
# a badge that outlives its release are the same misinformation, and the second
# is the one a release actually produces.
BADGE_VIOLATIONS=0
badge_check() { # badge_check <sidebar_file> <docs_root> <highest_shipped> [newest_tag]
  local sidebar="$1" docs_root="$2" highest="$3" newest="${4:-}"
  BADGE_VIOLATIONS=0

  if [ ! -f "$sidebar" ]; then
    echo "ERROR: sidebar config not found at: $sidebar" >&2
    return 2
  fi

  local entries
  if ! entries="$(sidebar_entries "$sidebar")"; then
    echo "ERROR: could not parse sidebar entries from $sidebar" >&2
    return 2
  fi
  if [ -z "$entries" ]; then
    echo "ERROR: parsed zero sidebar entries from $sidebar — has the config" >&2
    echo "       moved off literal { slug: \"…\" } entries (autogenerate)?" >&2
    return 2
  fi

  local slug badge page declared d want tab
  tab="$(printf '\t')"
  while IFS="$tab" read -r slug badge; do
    [ -z "$slug" ] && continue
    page=""
    # A slug resolves to <slug>.md or, for a section landing page, to
    # <slug>/index.md — Starlight accepts both. Resolving only the first form
    # would report "no page found" for a badged section index, which is a false
    # red on a config nobody touched.
    for d in "$docs_root/$slug.md" "$docs_root/$slug.mdx" \
             "$docs_root/$slug/index.md" "$docs_root/$slug/index.mdx"; do
      [ -f "$d" ] && page="$d" && break
    done
    declared=""
    if [ -n "$page" ]; then
      declared="$(declared_value "$page")"
      # A malformed value is reported by run_scan; no badge can be paired with it.
      if page_declares "$page" && ! grep -qE "$VERSION_TARGET_RE" <<<"$declared"; then
        continue
      fi
    fi

    # Forward: a page in a badged tree that declares an unshipped version must
    # carry that badge in the nav.
    want=""
    for d in $BADGE_DIRS; do
      case "$slug" in "$d"/*) want=1 ;; esac
    done
    if [ -n "$want" ] && [ -n "$declared" ] && [ "$(is_pending "$declared" "$highest" "$newest")" = "1" ]; then
      if [ -z "$badge" ]; then
        echo "VIOLATION: $sidebar: '$slug' has no badge, but the page declares documentedFor: $declared (unshipped)" >&2
        echo "    Add   badge: { text: \"$declared\", variant: \"caution\" }   to its sidebar entry."
        BADGE_VIOLATIONS=$((BADGE_VIOLATIONS + 1))
        continue
      elif [ "$badge" != "$declared" ]; then
        echo "VIOLATION: $sidebar: '$slug' is badged $badge but the page declares documentedFor: $declared" >&2
        BADGE_VIOLATIONS=$((BADGE_VIOLATIONS + 1))
        continue
      fi
    fi

    # Reverse: every version badge in the nav, in any tree, must be backed by a
    # matching unshipped declaration. This is the branch that turns red on the
    # release which ships 0.X — the badge has to come off with the callout.
    [ -z "$badge" ] && continue
    # A non-version badge ("New", "Deprecated") is not this gate's business.
    [ "$badge" = "?" ] && continue
    if [ -z "$page" ]; then
      echo "VIOLATION: $sidebar: '$slug' is badged $badge but no page was found for that slug" >&2
      BADGE_VIOLATIONS=$((BADGE_VIOLATIONS + 1))
    elif [ -z "$declared" ]; then
      echo "VIOLATION: $sidebar: '$slug' is badged $badge but the page declares no documentedFor" >&2
      echo "    A version badge is a claim about the page; the page has to make it too."
      BADGE_VIOLATIONS=$((BADGE_VIOLATIONS + 1))
    elif [ "$badge" != "$declared" ]; then
      echo "VIOLATION: $sidebar: '$slug' is badged $badge but the page declares documentedFor: $declared" >&2
      BADGE_VIOLATIONS=$((BADGE_VIOLATIONS + 1))
    elif [ "$(is_pending "$badge" "$highest" "$newest")" != "1" ]; then
      echo "VIOLATION: $sidebar: '$slug' is badged $badge, which has shipped" >&2
      echo "    Delete the badge — $badge is released, so the nav now understates the product."
      BADGE_VIOLATIONS=$((BADGE_VIOLATIONS + 1))
    fi
  done <<< "$entries"

  return 0
}

# Run the scan. Args: <roadmap> <docs_root> [baseline] [sidebar] [extra_files]
# [tags] [forward-modal waivers].
# Returns 1 on violations. Every optional arg is opt-in so the tense/pairing
# fixtures in self_test keep exercising exactly what they were written for.
run_scan() {
  local roadmap="$1" docs_root="$2" baseline="${3:-}" sidebar="${4:-}" extra_files="${5:-}"
  # Newline-separated git tag names (#4106). Empty = the pinned-latest check is
  # skipped, which is how the fixtures and the tagless CI image run it.
  local tags="${6:-}"
  # Ratcheted per-file allowance for the forward-modal scan (#4727); empty =
  # none, which is how every fixture runs.
  local fwd_waivers="${7:-}"
  # Shared "pull the 0.X out of a matched hit" pattern — every stale/forward
  # verb regex above already anchors on the surrounding words; this just lifts
  # the bare version number back out of whichever one matched.
  local version_num_re='0\.[0-9]+'

  if [ ! -f "$roadmap" ]; then
    echo "ERROR: roadmap source of truth not found at: $roadmap" >&2
    return 2
  fi

  # Build the shipped set.
  local shipped
  shipped="$(shipped_versions "$roadmap")"
  if [ -z "$shipped" ]; then
    echo "ERROR: no shipped versions parsed from $roadmap — has the" >&2
    echo "       '## Shipped' section / '### 0.X' header format changed?" >&2
    return 2
  fi

  # Highest shipped version, for the human-readable summary.
  local highest=""
  while IFS= read -r v; do
    [ -z "$v" ] && continue
    if [ -z "$highest" ] || [ "$(version_gt "$v" "$highest")" = "1" ]; then
      highest="$v"
    fi
  done <<< "$shipped"

  # Past/present-tense version anchors (ERE, used with grep -E). Each phrase is
  # an anchor immediately followed by a "0.X" token. We deliberately do NOT
  # match bare "in 0.X" or "for 0.X" — those are almost always forward-looking
  # ("planned for 0.6", "sequenced for 0.6"). The "In 0.X the …" form is the
  # present-tense framing the regression used ("In 0.2 the reaction allow-list
  # is …").
  local anchor_re='(shipped in|added in|landed in|introduced in|available in|released in|new in|as of|since|In) 0\.[0-9]+'

  # Subject form (#3739): the version is the grammatical subject of a
  # present-tense verb — "0.4 adds a constraint", "0.4 removes that toggle".
  # anchor_re cannot see it, because no anchor phrase precedes the version. The
  # leading class keeps "10.4 adds" from matching as 0.4.
  local subject_re='(^|[^0-9.])0\.[0-9]+ (adds|replaces|removes|introduces|makes|brings|drops|renames|moves|gains|splits|turns|changes)( |$|[[:punct:]])'

  # Future-tense modal qualifiers — if a matched line also carries one of these,
  # the claim is forward-looking ("In 0.3 My Work will group …") and is allowed.
  local future_re='(will |wo n.t |won.t |plans to |plan to |is planned|are planned|ships in|lands in|coming|expected to|is sequenced|are sequenced|sequenced for|planned for)'

  # Files to scan: .md / .mdx under docs_root, excluding the roadmap itself.
  # (ADRs live under docs/adr, outside docs_root, so they are excluded already.)
  # Frozen versions (docs_root/X.Y/) are excluded too; see the header.
  local files
  files="$(find "$docs_root" -type f \( -name '*.md' -o -name '*.mdx' \) \
    ! -path "$roadmap" ! -path "$docs_root/[0-9]*.[0-9]*/*" 2>/dev/null | drop_ignored_lines | sort)"

  # Plus the opt-in files outside docs_root (#3996). Appended to the same list
  # the three scans below iterate, so they get the tense, pairing and
  # stale-currency checks and nothing else — the ratchet and the badge check
  # build their own lists from docs_root and never see these.
  local extra
  for extra in $extra_files; do
    [ -f "$extra" ] || continue
    files="$files
$extra"
  done

  local violations=0
  local f hits lineno line ver
  local newest_release=""
  [ -z "$tags" ] || newest_release="$(printf '%s\n' "$tags" | newest_tag)"
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    # grep -nE gives "lineno:content" for every line carrying an anchor.
    hits="$(grep -nE "$anchor_re|$subject_re" "$f" 2>/dev/null || true)"
    [ -z "$hits" ] && continue
    while IFS= read -r hit; do
      [ -z "$hit" ] && continue
      lineno="${hit%%:*}"
      line="${hit#*:}"
      # Skip future-tense lines.
      if grep -qE "$future_re" <<<"$line"; then
        continue
      fi
      # Pull every version token that directly follows an anchor phrase and
      # check each against the highest shipped version.
      while read -r ver; do
        [ -z "$ver" ] && continue
        if [ "$(version_gt "$ver" "$highest")" = "1" ]; then
          echo "VIOLATION: $f:$lineno references unshipped version $ver in past/present tense" >&2
          echo "    $line" >&2
          violations=$((violations + 1))
        fi
      done < <(printf '%s\n' "$line" \
        | grep -oE "$anchor_re|$subject_re" \
        | grep -oE "$version_num_re")
    done <<< "$hits"
  done <<< "$files"

  # ── Front-matter pairing (#2608) ────────────────────────────────────────────
  #
  # The regex above can only see a claim that ANCHORS ITSELF to a version. It is
  # structurally blind to a page describing an unreleased feature in plain
  # present tense with no version mentioned anywhere — which is what four pages
  # did while this gate reported clean, telling a 0.3 self-hoster to use a
  # Share button that did not exist in their install. No regex decides that
  # question; the page has to say which version it documents.
  #
  # So: `documentedFor: "0.X"` in front matter, paired against the roadmap.
  #   unshipped 0.X  → the page MUST carry a "Ships in 0.X" callout
  #   shipped   0.X  → it must NOT (a callout left behind after the release is
  #                    the same lie in the other direction, and is the failure
  #                    mode a release will actually produce)
  #
  # Honest about the limit: this cannot catch a page that documents an
  # unreleased feature and declares nothing. It converts "did the author pick
  # the right tense" — unenforceable — into "the author named a version once,
  # and the banner is guaranteed to match it". Nor does it see a bare
  # ":::note[0.X]" badge naming an unshipped version, for the reason given at
  # callout_re below — declare documentedFor on such a page and the pairing
  # check will demand a real banner.
  #
  # Which banner forms count (#2818). This originally accepted exactly one
  # literal prefix, ":::note[Ships in 0.X". A banner phrased any other way was
  # invisible in BOTH directions — the pairing check could not confirm it, and
  # the post-release reverse check could not flag it once 0.X shipped. Seventeen
  # 0.4 banners had drifted into "Coming in 0.4", "Single sign-on lands in 0.4",
  # "Task CSV / Excel import ships in 0.4" (title text before the verb), and a
  # bare ":::note[0.4]" badge before anyone noticed. So any aside whose title
  # carries a future-tense verb immediately followed by the version counts, with
  # arbitrary title text allowed before the verb.
  #
  # Deliberately NOT recognized: the bare ":::note[0.X]" / ":::note[Added in
  # 0.X]" badges that mark SHIPPED behavior on dozens of pages. Reading those as
  # pre-release banners would fire the stale-banner branch below on every one of
  # them. A pre-release banner has to name its verb — which is why the drifted
  # bare-version 0.4 badges were retitled rather than matched here.
  local callout_re=':::(note|caution|tip|danger)\[[^]]*(ship(s|ping)?|com(e|es|ing)|land(s|ing)?|chang(e|es|ing)) in 0\.[0-9]+'

  local fm_violations=0
  local declared callout_vers v
  # A held target (#3229) must be the full grammar. "0.5-beta.2" reads as a
  # plain 0.5 and is swept at the first tag; "0.5.0-beta2" reads as 0.5.0.
  # Neither is visible as a mistake later, so it fails here, on the raw title.
  local title_re=':::(note|caution|tip|danger)\[[^]]*'
  local target_re='(ship(s|ping)?|com(e|es|ing)|land(s|ing)?|chang(e|es|ing)) in [0-9]+\.[0-9]+([A-Za-z0-9.-]*[A-Za-z0-9-])?'
  local bad
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    # Read the key only from the front-matter block (line 1 to the closing ---).
    declared="$(declared_value "$f")"
    if page_declares "$f" && ! grep -qE "$VERSION_TARGET_RE" <<<"$declared"; then
      echo "VIOLATION: $f declares documentedFor: \"$declared\", which is not a version" >&2
      echo "    Write 0.X, or the full tag as 0.X.Y or 0.X.Y-(alpha|beta|rc).N." >&2
      fm_violations=$((fm_violations + 1))
      declared=""
    fi
    # EVERY version named by a pre-release banner on the page, not just the
    # first: a page can legitimately carry banners for two versions, and taking
    # only the first made the pairing check depend on document order.
    callout_vers="$(mask_pending_targets "$f" "$highest" "$newest_release" \
      | grep -oEi "$callout_re" 2>/dev/null \
      | grep -oE "$version_num_re" | sort -u || true)"

    while IFS= read -r bad; do
      [ -z "$bad" ] && continue
      if ! grep -qE "$VERSION_TARGET_RE" <<<"${bad##* }"; then
        echo "VIOLATION: $f: callout title names a malformed target \"${bad##* }\"" >&2
        echo "    Write 0.X, or the full tag as 0.X.Y or 0.X.Y-(alpha|beta|rc).N." >&2
        fm_violations=$((fm_violations + 1))
      fi
    done < <(grep -oE "$title_re" "$f" 2>/dev/null | grep -oEi "$target_re" || true)

    # Pre-release pairing: an unshipped declaration needs a matching banner.
    if [ -n "$declared" ] && [ "$(is_pending "$declared" "$highest" "$newest_release")" = "1" ]; then
      if [[ "$declared" == *.*.* ]]; then
        # A full target needs a banner naming that same target: a bare
        # "Ships in 0.X" banner is swept at the first tag of 0.X, too early.
        full_targets="$(grep -oE "$title_re" "$f" 2>/dev/null | grep -oEi "$target_re" \
            | awk '{ print $NF }' || true)"
        if ! grep -qxF "$declared" <<<"$full_targets"; then
          echo "VIOLATION: $f declares documentedFor: $declared (unshipped) but carries no \"Ships in $declared\" callout" >&2
          fm_violations=$((fm_violations + 1))
        fi
      elif [ -z "$callout_vers" ]; then
        echo "VIOLATION: $f declares documentedFor: $declared (unshipped) but carries no \"Ships in $declared\" callout" >&2
        echo "    A reader on $highest would take this page as describing their install."
        fm_violations=$((fm_violations + 1))
      elif ! grep -qxF "$declared" <<<"$callout_vers"; then
        echo "VIOLATION: $f declares documentedFor: $declared but its callout says \"Ships in $(printf '%s' "$callout_vers" | sed -n 1p)\"" >&2
        fm_violations=$((fm_violations + 1))
      fi
    fi

    # Post-release reverse check — the branch that turns red on the release
    # which promotes 0.X into the roadmap's "## Shipped" section. It runs
    # whether or not the page declares documentedFor, because the banner alone
    # is the misinformation: a "not yet available" note on a shipped feature.
    while IFS= read -r v; do
      [ -z "$v" ] && continue
      if [ "$(version_gt "$v" "$highest")" != "1" ]; then
        if [ -n "$declared" ] && [ "$v" = "$declared" ]; then
          echo "VIOLATION: $f carries a \"Ships in $v\" callout, but documentedFor: $declared has shipped" >&2
          echo "    Delete the callout — $declared is released, so the banner now misinforms."
        else
          echo "VIOLATION: $f carries a \"Ships in $v\" callout for a version that has shipped" >&2
        fi
        fm_violations=$((fm_violations + 1))
      fi
    done <<< "$callout_vers"
  done <<< "$files"
  violations=$((violations + fm_violations))

  # ── Stale-currency phrasing (#3837) ─────────────────────────────────────────
  #
  # The checks above are both DIRECTIONAL in a way that left a hole: they catch
  # a version-anchored claim ("shipped in 0.X") or a callout TITLE ("Ships in
  # 0.X") once that version ships — but neither one reaches plain inline prose
  # or a table cell that says "Ships in 0.4" / "Coming in 0.4" outside a
  # callout bracket, nor a sentence that names an OLDER release as "the latest"
  # without ever saying "ships in". 0.4 promoted to Shipped and ~27 pages still
  # called 0.3 the latest release or "Ships in 0.4" in plain prose, and this
  # gate reported clean throughout (#3837) — `remove-ships-in-callouts.sh` only
  # ever deleted `:::note[Ships in 0.X]` blocks, never inline text.
  #
  # Three phrasings, matched tree-wide (not just inside a callout title):
  #   (a) inline "Ships/Lands/Comes/Coming in 0.X" — the same verb set as
  #       callout_re above, wherever it appears in body prose or a table cell.
  #   (b) "first beta is planned for 0.X" / "0.X is planned as the first
  #       beta" — the specific still-planned framing this repo's own 0.2..0.3
  #       page-banner boilerplate used for the 0.4 beta.
  #   (c) "latest release is <tag>" / "<tag> (the latest release)" — a tag
  #       naming an OLDER line once a newer one has shipped.
  # All three fire only once the NAMED version has shipped — a page correctly
  # saying "ships in 0.6" while 0.4 is highest must not be flagged, so this is
  # additive to, not a replacement for, the future_re exemption above (which
  # does not apply here: "ships in 0.X" carries no anchor phrase for future_re
  # to pair with, which is exactly why it was invisible before).
  local stale_status_re='\b(ships?|shipping|lands?|landing|comes?|coming)[[:space:]]+in[[:space:]]+0\.[0-9]+\b'
  local stale_planned_re='first[[:space:]]+beta[[:space:]]+is[[:space:]]+planned[[:space:]]+for[[:space:]]+0\.[0-9]+|0\.[0-9]+[[:space:]]+is[[:space:]]+planned[[:space:]]+as[[:space:]]+the[[:space:]]+first[[:space:]]+beta'
  local stale_latest_re='latest[[:space:]]+(tagged[[:space:]]+)?release[[:space:]]+is[^0-9]{0,40}0\.[0-9]+|0\.[0-9]+\.[0-9]+[^(]{0,30}\([^)]*latest[[:space:]]+release[^)]*\)'

  local stale_violations=0
  local stale_hits stale_hit stale_ver
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    # -z / null-joined so a phrase split across a markdown line-wrap (common —
    # prose is hand-wrapped at ~80 cols) is not invisible to a line-oriented
    # grep. Collapse whitespace (including the embedded newline) before
    # matching so the regexes above stay simple single-line patterns.
    local collapsed
    collapsed="$(mask_pending_targets "$f" "$highest" "$newest_release" \
      | tr '\n' ' ' | tr -s '[:space:]' ' ')"

    stale_hits="$(printf '%s' "$collapsed" | grep -ozEi "$stale_status_re" 2>/dev/null | tr '\0' '\n' || true)"
    while IFS= read -r stale_hit; do
      [ -z "$stale_hit" ] && continue
      stale_ver="$(printf '%s' "$stale_hit" | grep -oE "$version_num_re")"
      if [ "$(version_gt "$stale_ver" "$highest")" != "1" ]; then
        echo "VIOLATION: $f: inline stale-currency phrase for shipped $stale_ver: \"$stale_hit\"" >&2
        echo "    $stale_ver has shipped — use past tense (\"shipped in $stale_ver\") instead." >&2
        stale_violations=$((stale_violations + 1))
      fi
    done <<< "$stale_hits"

    stale_hits="$(printf '%s' "$collapsed" | grep -ozEi "$stale_planned_re" 2>/dev/null | tr '\0' '\n' || true)"
    while IFS= read -r stale_hit; do
      [ -z "$stale_hit" ] && continue
      stale_ver="$(printf '%s' "$stale_hit" | grep -oE "$version_num_re" | tail -n 1)"
      if [ "$(version_gt "$stale_ver" "$highest")" != "1" ]; then
        echo "VIOLATION: $f: \"first beta is planned\" phrasing for shipped $stale_ver: \"$stale_hit\"" >&2
        echo "    $stale_ver has already shipped as the first beta — say so in past tense." >&2
        stale_violations=$((stale_violations + 1))
      fi
    done <<< "$stale_hits"

    stale_hits="$(printf '%s' "$collapsed" | grep -ozEi "$stale_latest_re" 2>/dev/null | tr '\0' '\n' || true)"
    while IFS= read -r stale_hit; do
      [ -z "$stale_hit" ] && continue
      stale_ver="$(printf '%s' "$stale_hit" | grep -oE "$version_num_re" | tail -n 1)"
      if [ "$(version_gt "$stale_ver" "$highest")" != "1" ] && [ "$stale_ver" != "$highest" ]; then
        echo "VIOLATION: $f: \"latest release\" points at superseded $stale_ver (highest shipped: $highest): \"$stale_hit\"" >&2
        stale_violations=$((stale_violations + 1))
      fi
    done <<< "$stale_hits"
  done <<< "$files"

  # ── Pinned "latest release is <tag>" claims (#4106) ────────────────────────
  #
  # The block above compares at major.minor, so "the latest release is
  # v0.4.0-beta.1" passed for the whole of 0.4 while beta.4 shipped: a pinned
  # tag asserted as "latest" in present tense goes stale at every prerelease,
  # and this gate could not see below the minor. The fix is to point at the
  # Releases page instead of naming a tag, so this check exists to catch a
  # pinned claim, not to keep one current. Compared against the newest git tag
  # by full prerelease ordering (newest_tag). Historical phrasing ("first
  # shipped as beta.1") is not matched: it has no "latest ... is" anchor.
  if [ -n "$tags" ]; then
    local newest pin_re pin_hits pin_hit pin_ver
    newest="$(printf '%s\n' "$tags" | newest_tag)"
    pin_re='(latest|newest)[[:space:]]+(tagged[[:space:]]+|shipped[[:space:]]+)?(pre-?)?release[[:space:]]+is[[:space:]]+(the[[:space:]]+)?`?v?[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?`?'
    while IFS= read -r f; do
      [ -z "$f" ] && continue
      local pin_collapsed
      pin_collapsed="$(tr '\n' ' ' < "$f" | tr -s '[:space:]' ' ')"
      pin_hits="$(printf '%s' "$pin_collapsed" | grep -ozEi "$pin_re" 2>/dev/null | tr '\0' '\n' || true)"
      while IFS= read -r pin_hit; do
        [ -z "$pin_hit" ] && continue
        pin_ver="$(printf '%s' "$pin_hit" | grep -oE 'v?[0-9]+\.[0-9]+\.[0-9]+(-[a-z]+\.[0-9]+)?' | tail -n 1)"
        if [ "${pin_ver#v}" != "${newest#v}" ]; then
          echo "VIOLATION: $f: pinned \"latest release\" names $pin_ver but the newest tag is $newest: \"$pin_hit\"" >&2
          echo "    Link the Releases page (https://gitlab.com/trueppm/trueppm/-/releases) instead of pinning a tag." >&2
          stale_violations=$((stale_violations + 1))
        fi
      done <<< "$pin_hits"
    done <<< "$files"
  fi

  # ── Forward-tense prose about a shipped version (#4058) ────────────────────
  #
  # (a) above needs the literal "ships in 0.X". Free prose says it many other
  # ways — "lands with the 0.4 beta", "ships in the OSS core at 0.4", "(lands
  # 0.4)", "planned for 0.4", "0.4 will add" — and after 0.4 shipped, ~30 such
  # statements sat on a green pipeline across pages no other gate reads. Only
  # fires once the NAMED version is shipped, so "planned for 0.6" stays legal.
  #
  # Opt-out: a line carrying `tense-ok` is dropped before matching, for a
  # sentence that is deliberately forward-tense about a shipped version (a
  # quoted historical statement, say). Keep it rare; explain it on the line.
  local fwd_verb_re='\b(ships?|lands?|landing|arrives?|coming|planned|scheduled|slated|follows?)[[:space:]]+((in|for|at|with|by)[[:space:]]+)?(the[[:space:]]+)?0\.[0-9]+\b'
  local fwd_far_re='\b(ships?|lands?|arrives?)[[:space:]]+[^.;|]{0,40}[[:space:]](at|with|in)[[:space:]]+(the[[:space:]]+)?0\.[0-9]+\b'
  local fwd_will_re='(^|[^0-9.])0\.[0-9]+([[:space:]]+(beta|release))?[[:space:]]+(will|is[[:space:]]+planned|is[[:space:]]+expected|is[[:space:]]+sequenced)\b'
  local fwd_hits fwd_hit fwd_ver fm_hits_all
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    local fwd_text
    fwd_text="$(mask_pending_targets "$f" "$highest" "$newest_release" \
      | grep -v 'tense-ok' | tr -d '*' | tr '\n' ' ' | tr -s '[:space:]' ' ')"
    fwd_hits="$(printf '%s' "$fwd_text" | grep -ozEi -e "$fwd_verb_re" -e "$fwd_far_re" -e "$fwd_will_re" 2>/dev/null | tr '\0' '\n' || true)"
    while IFS= read -r fwd_hit; do
      [ -z "$fwd_hit" ] && continue
      fwd_ver="$(printf '%s' "$fwd_hit" | grep -oE "$version_num_re" | tail -n 1)"
      if [ "$(version_gt "$fwd_ver" "$highest")" != "1" ]; then
        echo "VIOLATION: $f: future-tense prose about shipped $fwd_ver: \"$fwd_hit\"" >&2
        echo "    $fwd_ver has shipped — rewrite in past/present tense (or add \`tense-ok\` to the line if deliberate)." >&2
        stale_violations=$((stale_violations + 1))
      fi
    done <<< "$fwd_hits"
  done <<< "$files"
  # ── Forward-modal sentences naming a shipped version (#4727) ───────────────
  # Sentence-level companion to the #4058 patterns; see forward_modal_hits.
  # Pages that predate the rule are listed with a per-file count in the waivers
  # file, which can only shrink: more hits than waived is a violation, and so is
  # fewer (lower the number), so a fixed page never keeps a stale allowance.
  local fm_rel fm_count fm_waived fm_sent
  while IFS= read -r f; do
    [ -z "$f" ] && continue
    fm_hits_all="$(forward_modal_hits "$f" "$highest")"
    fm_count=0
    [ -n "$fm_hits_all" ] && fm_count="$(printf '%s\n' "$fm_hits_all" | wc -l | tr -d ' ')"
    fm_rel="${f#"$docs_root"/}"
    fm_waived=0
    if [ -n "$fwd_waivers" ] && [ -f "$fwd_waivers" ]; then
      fm_waived="$(awk -v p="$fm_rel" '$1==p{print $2}' "$fwd_waivers" | sed -n 1p)"
      fm_waived="${fm_waived:-0}"
    fi
    if [ "$fm_count" -gt "$fm_waived" ]; then
      while IFS= read -r fm_sent; do
        [ -z "$fm_sent" ] && continue
        echo "VIOLATION: $f: future-tense sentence about a shipped version: \"$fm_sent\"" >&2
      done <<< "$fm_hits_all"
      echo "    That version has shipped — rewrite in present/past tense (or add \`tense-ok\` to the line if deliberate)." >&2
      stale_violations=$((stale_violations + fm_count - fm_waived))
    elif [ "$fm_count" -lt "$fm_waived" ]; then
      echo "VIOLATION: $fwd_waivers allows $fm_waived for $fm_rel but only $fm_count remain — lower it (drop the line at 0)." >&2
      stale_violations=$((stale_violations + 1))
    fi
  done <<< "$files"
  # A waiver whose page is gone, or that names no scanned file, is dead weight.
  if [ -n "$fwd_waivers" ] && [ -f "$fwd_waivers" ]; then
    while IFS= read -r fm_rel; do
      [ -z "$fm_rel" ] && continue
      if [ ! -f "$docs_root/$fm_rel" ]; then
        echo "VIOLATION: $fwd_waivers lists $fm_rel, which no longer exists" >&2
        stale_violations=$((stale_violations + 1))
      fi
    done <<< "$(awk 'NF && $1 !~ /^#/ {print $1}' "$fwd_waivers")"
  fi
  violations=$((violations + stale_violations))

  # Declaration coverage (#2846) — only when a baseline path is supplied, so the
  # tense/pairing fixtures above keep testing exactly what they were written for.
  if [ -n "$baseline" ]; then
    if ! declaration_ratchet "$docs_root" "$baseline"; then
      return 2
    fi
    violations=$((violations + RATCHET_VIOLATIONS))
  fi

  # Sidebar badge pairing (#2908) — only when a sidebar path is supplied.
  if [ -n "$sidebar" ]; then
    if ! badge_check "$sidebar" "$docs_root" "$highest" "$newest_release"; then
      return 2
    fi
    violations=$((violations + BADGE_VIOLATIONS))
  fi

  echo ""
  echo "Shipped versions (from roadmap): $(echo "$shipped" | tr '\n' ' ')(highest: $highest)"
  if [ "$violations" -gt 0 ]; then
    {
      echo ""
      echo "ERROR: $violations version-tense violation(s) found."
      echo "Past/present-tense version claims must reference a SHIPPED version."
      echo "For unshipped versions use future tense (\"ships in 0.X\", \"lands in 0.X\")."
      echo ""
      echo "If a page documents behavior that has not been released, declare it:"
      echo "  documentedFor: \"0.X\"   in front matter, plus a :::note[Ships in 0.X] callout."
      echo "Once 0.X ships, delete the callout — the roadmap move is what makes it stale."
      echo "Source of truth: $roadmap"
    } >&2
    return 1
  fi
  echo "OK: no past/present-tense claims reference an unshipped version."
  return 0
}

self_test() {
  local tmp
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064  # expand $tmp now, not at trap time.
  trap "rm -rf '$tmp'" EXIT
  # An empty-but-present declaration-coverage baseline file, used by fixtures
  # that need the ratchet armed without actually baselining anything.
  local empty_baseline_contents='# baseline\n'
  # The two outcomes every case helper below compares its "$expect" against.
  # Call sites still pass the bare word (expect-pass/expect-fail, unquoted) —
  # that convention is unchanged and matches the same style used elsewhere in
  # this script and in check-adr-status.sh; only the comparison literal moves.
  local expect_pass_val='expect-pass' expect_fail_val='expect-fail'
  local docs="$tmp/docs"
  mkdir -p "$docs/overview" "$docs/features"

  cat >"$docs/overview/roadmap.md" <<'MD'
## Shipped

### 0.1 — first release

### 0.2 — second release

## Underway

### 0.3 — agile team
MD

  # Good page: shipped reference (0.2) past-tense + unshipped future-tense.
  cat >"$docs/features/good.md" <<'MD'
The feature shipped in 0.2.
In 0.3 My Work will group your tasks differently.
The full picker ships in 0.3.
0.2 adds a column to the grid.
0.3 will add a database constraint.
Version 10.3 adds nothing new.
MD

  # Bad page: unshipped reference (0.3) in past tense.
  cat >"$docs/features/bad.md" <<'MD'
The emoji picker shipped in 0.3.
MD

  # run_scan scans a directory; isolate good vs bad into separate dirs so a
  # violation in one fixture can't mask a false-positive in the other.
  local gdir="$tmp/g" bdir="$tmp/b"
  mkdir -p "$gdir" "$bdir"
  cp "$docs/overview/roadmap.md" "$gdir/"; cp "$docs/features/good.md" "$gdir/"
  cp "$docs/overview/roadmap.md" "$bdir/"; cp "$docs/features/bad.md" "$bdir/"

  if run_scan "$gdir/roadmap.md" "$gdir" >/dev/null 2>&1; then
    echo "SELF-TEST OK: good content accepted."
  else
    echo "SELF-TEST FAILED: good content was rejected." >&2
    return 1
  fi

  if run_scan "$bdir/roadmap.md" "$bdir" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: unshipped past-tense claim was accepted." >&2
    return 1
  else
    echo "SELF-TEST OK: unshipped past-tense claim correctly rejected."
  fi

  # Frozen docs version: the same page is history under docs/0.4/ and a violation
  # in the live tree. Both checks that read a version are covered: the tense scan
  # and the callout pairing ("Ships in 0.2" where 0.2 has shipped).
  local fzdir="$tmp/fz"
  mkdir -p "$fzdir/0.4/features" "$fzdir/features"
  cp "$docs/overview/roadmap.md" "$fzdir/"
  printf '%s\n' 'The picker shipped in 0.3.' ':::note[Ships in 0.2]' 'x' ':::' \
    >"$fzdir/0.4/features/page.md"
  if ! run_scan "$fzdir/roadmap.md" "$fzdir" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: a frozen docs version was held to the live roadmap." >&2
    return 1
  fi
  mv "$fzdir/0.4/features/page.md" "$fzdir/features/page.md"
  if run_scan "$fzdir/roadmap.md" "$fzdir" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: the frozen page's text was accepted in the live tree." >&2
    return 1
  fi
  echo "SELF-TEST OK: a frozen docs version is skipped; the same live page is rejected."

  # Subject form (#3739): the version is the subject of a present-tense verb and
  # no anchor phrase precedes it, so anchor_re alone never sees the claim.
  local sdir="$tmp/s"
  mkdir -p "$sdir"
  cp "$docs/overview/roadmap.md" "$sdir/"
  printf '%s\n' '0.3 adds a database constraint that forbids it.' >"$sdir/subject.md"
  if run_scan "$sdir/roadmap.md" "$sdir" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: unshipped subject-form present tense (\"0.3 adds\") was accepted." >&2
    return 1
  else
    echo "SELF-TEST OK: unshipped subject-form present tense correctly rejected."
  fi

  # ── documentedFor pairing (#2608) ──────────────────────────────────────────
  # These four cases are the whole reason the key exists: none of them mentions
  # a version in prose, so the regex above sees nothing in any of them. Each
  # fixture goes in its own directory so one verdict cannot mask another.
  local case_dir
  fm_case() { # fm_case <name> <expect-pass|expect-fail> <page-body>
    local name="$1" expect="$2" body="$3"
    case_dir="$tmp/fm-$name"
    mkdir -p "$case_dir"
    cp "$docs/overview/roadmap.md" "$case_dir/"
    printf '%s\n' "$body" > "$case_dir/page.md"
    if run_scan "$case_dir/roadmap.md" "$case_dir" >/dev/null 2>&1; then
      if [ "$expect" = "$expect_pass_val" ]; then
        echo "SELF-TEST OK: $name accepted."
      else
        echo "SELF-TEST FAILED: $name was accepted and should not be." >&2
        return 1
      fi
    else
      if [ "$expect" = "$expect_fail_val" ]; then
        echo "SELF-TEST OK: $name correctly rejected."
      else
        echo "SELF-TEST FAILED: $name was rejected and should not be." >&2
        return 1
      fi
    fi
  }

  # Unshipped (0.3 is Underway in the fixture roadmap) and unbannered — the
  # exact shape of the four pages this gate reported clean.
  fm_case "unshipped-without-callout" expect-fail '---
title: Sharing
documentedFor: "0.3"
---

Click **Share** to generate a public link.' || return 1

  fm_case "unshipped-with-callout" expect-pass '---
title: Sharing
documentedFor: "0.3"
---

:::note[Ships in 0.3]
Not in the latest release.
:::

Click **Share** to generate a public link.' || return 1

  # The failure a release actually produces: the version ships, the banner stays.
  fm_case "shipped-with-stale-callout" expect-fail '---
title: Sharing
documentedFor: "0.2"
---

:::note[Ships in 0.2]
Not in the latest release.
:::

Click **Share** to generate a public link.' || return 1

  # A page documenting long-shipped behavior needs no key at all.
  fm_case "no-key-no-callout" expect-pass '---
title: Sharing
---

Click **Share** to generate a public link.' || return 1

  # ── Widened banner phrasings (#2818) ───────────────────────────────────────
  # Each of these is a real phrasing found in the docs tree that the original
  # literal ":::note[Ships in 0.X" matcher could not see. They are paired: the
  # pre-release case proves the phrasing SATISFIES the pairing check, and the
  # post-release case proves the same phrasing gets FLAGGED once the version
  # moves into "## Shipped". The second half is the whole point — a banner the
  # gate cannot see is a banner that survives the tag as misinformation.
  fm_case "unshipped-coming-in" expect-pass '---
title: Sharing
documentedFor: "0.3"
---

:::note[Coming in 0.3]
Not in the latest release.
:::' || return 1

  fm_case "unshipped-lands-in" expect-pass '---
title: Single sign-on
documentedFor: "0.3"
---

:::note[Single sign-on lands in 0.3]
Not in the latest release.
:::' || return 1

  fm_case "unshipped-changing-in" expect-pass '---
title: Offline sync
documentedFor: "0.3"
---

:::caution[Changing in 0.3]
The watermark changes with the next tag.
:::' || return 1

  # Title text BEFORE the verb — the csv-import-export.md form.
  fm_case "unshipped-text-before-verb" expect-pass '---
title: CSV import
documentedFor: "0.3"
---

:::note[Task CSV / Excel import ships in 0.3]
Not in the latest release.
:::' || return 1

  fm_case "shipped-stale-coming-in" expect-fail '---
title: Sharing
documentedFor: "0.2"
---

:::note[Coming in 0.2]
Not in the latest release.
:::' || return 1

  # A declaration outside the grammar (#3229). Read as its leading "0.3" it paired
  # with this banner and passed, then turned over at the first tag of 0.3.
  fm_case "declared-target-without-patch" expect-fail '---
title: Sharing
documentedFor: "0.3-beta.2"
---

:::note[Ships in 0.3]
Not in the latest release.
:::' || return 1

  fm_case "declared-value-with-comment" expect-pass '---
title: Sharing
documentedFor: '"'"'0.3'"'"' # the next release
---

:::note[Ships in 0.3]
Not in the latest release.
:::' || return 1

  # No documentedFor key at all — the banner alone must still be flagged.
  fm_case "shipped-stale-lands-in-no-key" expect-fail '---
title: Single sign-on
---

:::note[Single sign-on lands in 0.2]
Not in the latest release.
:::' || return 1

  fm_case "shipped-stale-changing-in-no-key" expect-fail '---
title: Offline sync
---

:::caution[Changing in 0.2]
The watermark changed with that tag.
:::' || return 1

  fm_case "shipped-stale-text-before-verb-no-key" expect-fail '---
title: CSV import
---

:::note[Task CSV / Excel import ships in 0.2]
Not in the latest release.
:::' || return 1

  # ── Exclusions that must keep working ──────────────────────────────────────
  # The shipped-version badge conventions used across dozens of pages. If the
  # widened matcher read these as pre-release banners, the reverse check would
  # fire on every one of them and the gate would be permanently red.
  fm_case "shipped-bare-version-badge" expect-pass '---
title: Calendars
---

:::note[0.1]
Calendars shipped in 0.1 and are part of the **Community (OSS)** edition.
:::' || return 1

  fm_case "shipped-added-in-badge" expect-pass '---
title: Email
---

:::note[Added in 0.2 (alpha)]
This page documents functionality added in **TruePPM 0.2**.
:::' || return 1

  # ── Stale-currency phrasing (#3837) ────────────────────────────────────────
  # None of these carry documentedFor or a callout — the whole point is that
  # they were previously invisible in plain prose / a table cell, not just in
  # a callout title. Paired the same way as the widened-banner cases above:
  # the unshipped form must stay accepted, and the shipped form must flip to
  # rejected once the named version is the one that shipped.
  fm_case "inline-ships-unshipped" expect-pass \
    'The importer ships in 0.3.' || return 1

  fm_case "inline-ships-shipped" expect-fail \
    'The importer ships in 0.2.' || return 1

  fm_case "inline-ships-shipped-capitalized" expect-fail \
    '| **Sentinel** | **Experimental** | Ships in 0.2 as experimental. |' || return 1

  fm_case "inline-lands-shipped" expect-fail \
    'The exceptions sub-resource **lands in 0.1**.' || return 1

  fm_case "inline-coming-shipped" expect-fail \
    '`status_date` | *(coming in 0.2)* The data date this run was computed against.' || return 1

  # A hand-wrapped markdown line splits the phrase across a newline — the
  # exact shape that broke `**ship\nin 0.4** (the first beta).` in
  # administration/deployment.md during the #3837 sweep. Must still be caught.
  fm_case "inline-ships-line-wrapped" expect-fail \
    $'These knobs, along with the rest, **ship\nin 0.2** (this release).' || return 1

  fm_case "first-beta-planned-unshipped" expect-pass \
    '0.2 is an alpha release; the first beta is planned for 0.3.' || return 1

  fm_case "first-beta-planned-shipped" expect-fail \
    '0.2 is an alpha release; the first beta is planned for 0.2.' || return 1

  fm_case "is-planned-as-first-beta-shipped" expect-fail \
    'the release line stays alpha through 0.1, and 0.2 is planned as the first beta.' || return 1

  fm_case "latest-release-current" expect-pass \
    'The latest release is the `v0.2.0-alpha.1` pre-release.' || return 1

  fm_case "latest-release-stale" expect-fail \
    'The latest release is the `v0.1.0-alpha.1` pre-release; the release line stays alpha.' || return 1

  fm_case "latest-release-paren-form-stale" expect-fail \
    'On `v0.1.0-alpha.3` (the latest release) only the username is matched.' || return 1

  fm_case "latest-release-paren-form-current" expect-pass \
    'On `v0.2.0-alpha.1` (the latest release) only the username is matched.' || return 1

  # ── Pinned "latest release" vs the newest git tag (#4106) ──────────────────
  # The minor-level check above cannot see `v0.4.0-beta.1` going stale while
  # beta.4 exists. Ordering is tested directly first: a wrong comparator passes
  # every pin_case below by accident, so it gets its own assertions.
  local ordering
  ordering="$(printf '%s\n' v0.4.0-beta.4 v0.4.0-beta.10 v0.4.0-beta.9 | newest_tag)"
  [ "$ordering" = "v0.4.0-beta.10" ] || {
    echo "SELF-TEST FAILED: newest_tag chose '$ordering' over beta.10." >&2
    return 1
  }
  ordering="$(printf '%s\n' v0.4.0-beta.9 v0.4.0-rc.1 | newest_tag)"
  [ "$ordering" = "v0.4.0-rc.1" ] || {
    echo "SELF-TEST FAILED: newest_tag chose '$ordering' over rc.1." >&2
    return 1
  }
  ordering="$(printf '%s\n' v0.4.0-rc.2 v0.4.0 | newest_tag)"
  [ "$ordering" = "v0.4.0" ] || {
    echo "SELF-TEST FAILED: newest_tag chose '$ordering' over stable 0.4.0." >&2
    return 1
  }
  echo "SELF-TEST OK: newest_tag orders beta.N numerically and rc/stable above beta."

  pin_case() { # pin_case <name> <expect-pass|expect-fail> <tags> <body>
    local name="$1" expect="$2" tags="$3" body="$4"
    local dir="$tmp/pin-$name"
    mkdir -p "$dir/docs"
    cp "$docs/overview/roadmap.md" "$dir/docs/"
    printf '%s\n' "$body" > "$dir/README.md"
    if run_scan "$dir/docs/roadmap.md" "$dir/docs" "" "" "$dir/README.md" "$tags" >/dev/null 2>&1; then
      if [ "$expect" != "$expect_pass_val" ]; then
        echo "SELF-TEST FAILED: pinned-latest $name was accepted and should not be." >&2
        return 1
      fi
      echo "SELF-TEST OK: pinned-latest $name accepted."
    else
      if [ "$expect" != "$expect_fail_val" ]; then
        echo "SELF-TEST FAILED: pinned-latest $name was rejected and should not be." >&2
        return 1
      fi
      echo "SELF-TEST OK: pinned-latest $name rejected."
    fi
  }

  pin_case "stale-beta1-behind-beta4" expect-fail "$(printf 'v0.4.0-beta.1\nv0.4.0-beta.4')" \
    'The latest tagged release is `0.4.0-beta.1`. A rigorous harness.' || return 1

  pin_case "historical-first-beta" expect-pass "$(printf 'v0.4.0-beta.1\nv0.4.0-beta.4')" \
    'The first beta was `v0.4.0-beta.1` (September 15, 2026); the newest tag is on the Releases page.' || return 1

  pin_case "current-latest-numeric-order" expect-pass "$(printf 'v0.4.0-beta.4\nv0.4.0-beta.10')" \
    'The latest tagged release is the `0.4.0-beta.10` pre-release.' || return 1

  pin_case "stale-behind-rc" expect-fail "$(printf 'v0.4.0-beta.9\nv0.4.0-rc.1')" \
    'The latest release is v0.4.0-beta.9; the release line is still a beta.' || return 1

  pin_case "stale-behind-stable" expect-fail "$(printf 'v0.4.0-rc.2\nv0.4.0')" \
    'The latest release is `v0.4.0-rc.2`.' || return 1

  # ── Held callout targets (#3229) ───────────────────────────────────────────
  # The fixture roadmap decides what is shipped; pick a target on a shipped line.
  local held_body=':::note[Ships in 0.2.0-beta.2]
This ships in 0.2.0-beta.2.
:::'
  pin_case "held-target-not-yet-tagged" expect-pass "v0.2.0-beta.1" "$held_body" || return 1
  pin_case "held-target-now-tagged" expect-fail "v0.2.0-beta.2" "$held_body" || return 1
  pin_case "held-target-passed-by-rc" expect-fail "v0.2.0-rc.1" "$held_body" || return 1

  # A mistyped target is rejected, not silently read as a shorter version.
  pin_case "target-missing-patch" expect-fail "v0.2.0-beta.1" \
    ':::note[Ships in 0.9-beta.2]' || return 1
  pin_case "target-prerelease-without-dot" expect-fail "v0.2.0-beta.1" \
    ':::note[Ships in 0.9.0-beta2]' || return 1

  pin_case "no-tags-skips" expect-pass "" \
    'The latest release is v0.4.0-beta.1.' || return 1

  # ── Forward-tense prose about a shipped version (#4058) ────────────────────
  # Phrasings the literal "ships in 0.X" check cannot see. Each shipped-version
  # form must be rejected; the same phrasing about an unshipped version, and a
  # line carrying the tense-ok opt-out, must stay accepted.
  fm_case "fwd-lands-with-shipped" expect-fail \
    'The importer lands with the 0.2 beta.' || return 1
  fm_case "fwd-lands-with-unshipped" expect-pass \
    'The importer lands with the 0.3 beta.' || return 1
  fm_case "fwd-ships-at-shipped" expect-fail \
    'SSO through your own IdP ships in the OSS core at 0.2.' || return 1
  fm_case "fwd-table-cell-shipped" expect-fail \
    '| Basic SSO | Community | Login federation (lands 0.2) |' || return 1
  fm_case "fwd-planned-for-shipped" expect-fail \
    'The read-only MCP server planned for 0.2 binds to that set.' || return 1
  fm_case "fwd-planned-for-unshipped" expect-pass \
    'The read-only MCP server planned for 0.3 binds to that set.' || return 1
  fm_case "fwd-will-shipped" expect-fail \
    'Today the column is static, and 0.2 will add a trend arrow.' || return 1
  fm_case "fwd-will-unshipped" expect-pass \
    'Today the column is static, and 0.3 will add a trend arrow.' || return 1
  fm_case "fwd-bold-wrapped-shipped" expect-fail \
    'Automatic sync (lands in **0.2**) and more.' || return 1
  fm_case "fwd-past-tense-ok" expect-pass \
    'The importer shipped with the 0.2 beta and landed in 0.2.' || return 1
  fm_case "fwd-tense-ok-optout" expect-pass \
    'The importer lands with the 0.2 beta. <!-- tense-ok: quoted from the original announcement -->' || return 1

  # ── Forward-modal sentences naming a shipped version (#4727) ───────────────
  # The two phrases below are the ones from #4727 that name a version in the
  # sentence. They sat on a green pipeline because "will" is not adjacent to the
  # version, which is all the #4058 patterns look for. 0.2 is shipped in this
  # fixture roadmap, 0.3 is not.
  fm_case "modal-from-version-will" expect-fail \
    'From **0.2**, a run will be recorded only when it is triggered by a Scheduler or above.' || return 1
  fm_case "modal-lifts-in-version-will" expect-fail \
    'The engine restriction lifts in 0.2 (#1385 -- `monte_carlo()` will honor per-task calendars).' || return 1
  fm_case "modal-hard-wrapped" expect-fail \
    'From 0.2 the export
will also write the constraint
for any task with a start.' || return 1
  fm_case "modal-bullet-isolated" expect-pass \
    '- Added in 0.2 and stable.
- Anything else will be rejected.' || return 1
  # False-positive shapes that must stay accepted.
  fm_case "modal-unshipped-version" expect-pass \
    'From 0.3, a run will be recorded only when it is triggered by a Scheduler.' || return 1
  fm_case "modal-shipped-and-unshipped-one-line" expect-pass \
    '0.2 records every run; from 0.3 a run will be recorded only for Schedulers.' || return 1
  fm_case "modal-past-framed-shipped" expect-pass \
    'Outcome of the last close attempt, and whether it will be retried (shipped in 0.2).' || return 1
  fm_case "modal-possessive" expect-pass \
    'This is the posture 0.2'"'"'s carve-out encourages, so you will see it by default.' || return 1
  fm_case "modal-tense-ok" expect-pass \
    'From 0.2 a run will be recorded only for Schedulers. <!-- tense-ok: quoted -->' || return 1
  # Known blind spot, pinned so it is a decision and not an accident: a `will`
  # sentence that names no version is invisible to a sentence-level check, and
  # scoping by section was measured as mostly noise. These are the other three
  # #4727 phrases; they were fixed by hand and are caught in review.
  fm_case "modal-blind-spot-no-version-history" expect-pass \
    'The history will be available at:' || return 1
  fm_case "modal-blind-spot-no-version-retention" expect-pass \
    'OSS will keep the newest 100 runs per project.' || return 1
  fm_case "modal-blind-spot-no-version-status-date" expect-pass \
    'A new optional `status_date` field on the project will set that anchor.' || return 1

  # Waiver ratchet: a ceiling that may only shrink.
  wv_case() { # wv_case <name> <expect-pass|expect-fail> <waiver-line-or-empty>
    local name="$1" expect="$2" wline="$3"
    local dir="$tmp/wv-$name"
    mkdir -p "$dir"
    cp "$docs/overview/roadmap.md" "$dir/"
    printf '%s\n' 'From 0.2 the app will refuse to boot on zero.' > "$dir/page.md"
    printf '# waivers\n%s\n' "$wline" > "$dir/waivers.txt"
    if run_scan "$dir/roadmap.md" "$dir" "" "" "" "" "$dir/waivers.txt" >/dev/null 2>&1; then
      if [ "$expect" = "$expect_pass_val" ]; then
        echo "SELF-TEST OK: $name accepted."
      else
        echo "SELF-TEST FAILED: $name was accepted and should not be." >&2
        return 1
      fi
    elif [ "$expect" = "$expect_fail_val" ]; then
      echo "SELF-TEST OK: $name correctly rejected."
    else
      echo "SELF-TEST FAILED: $name was rejected and should not be." >&2
      return 1
    fi
  }
  wv_case "waiver-exact" expect-pass "page.md 1" || return 1
  wv_case "waiver-none" expect-fail "" || return 1
  wv_case "waiver-too-generous" expect-fail "page.md 2" || return 1
  wv_case "waiver-page-gone" expect-fail "$(printf 'page.md 1\ngone.md 1')" || return 1

  # -- Files outside docs_root (#3996) ---------------------------------------
  # README.md is named by the .claude/rules/docs.md rule and was never walked by the scan.
  # These cases pin the three properties the extension has to hold: an extra
  # file IS scanned, a missing one is a silent no-op rather than a crash, and
  # it is exempt from the declaration ratchet (it has no front matter and no
  # sidebar entry, so demanding `documentedFor` on it would be ceremony).
  extra_case() { # extra_case <name> <expect-pass|expect-fail> <body> [extra-arg-override]
    local name="$1" expect="$2" body="$3"
    local dir="$tmp/xf-$name"
    # README sits OUTSIDE docs_root — that is the whole point. Nesting it
    # inside would let the ordinary directory walk find it and every verdict
    # below would be about the walk, not about the extra-file wiring.
    mkdir -p "$dir/docs"
    cp "$docs/overview/roadmap.md" "$dir/docs/"
    printf '%s\n' "$body" > "$dir/README.md"
    local extra="${4-$dir/README.md}"
    # Empty baseline and sidebar paths keep the ratchet and badge check out of
    # it; docs_root holds only the roadmap, so any verdict here comes from the
    # extra file alone.
    if run_scan "$dir/docs/roadmap.md" "$dir/docs" "" "" "$extra" >/dev/null 2>&1; then
      if [ "$expect" = "$expect_pass_val" ]; then
        echo "SELF-TEST OK: extra-file $name accepted."
      else
        echo "SELF-TEST FAILED: extra-file $name was accepted and should not be." >&2
        return 1
      fi
    else
      if [ "$expect" = "$expect_fail_val" ]; then
        echo "SELF-TEST OK: extra-file $name correctly rejected."
      else
        echo "SELF-TEST FAILED: extra-file $name was rejected and should not be." >&2
        return 1
      fi
    fi
  }

  # The scan reaches it at all: an unshipped past-tense claim in README fails.
  extra_case "readme-unshipped-past-tense" expect-fail \
    'Multi-arch images shipped in 0.3.' || return 1

  # ...and the stale-currency scan reaches it too — the phrasing that survives
  # a tag. This is the branch a release actually produces on README.
  extra_case "readme-stale-ships-in" expect-fail \
    'A hosted public demo ships in 0.2 alongside the beta.' || return 1

  # Correct content in the same file must stay green, or the gate is useless.
  extra_case "readme-correct-tense" expect-pass \
    'Multi-arch images shipped in 0.2; the hosted demo ships in 0.3.' || return 1

  # Without the extra argument the same bad README is invisible — the state
  # this gate was in before #3996, asserted so the wiring cannot silently
  # regress to it.
  extra_case "readme-not-passed-is-unscanned" expect-pass \
    'Multi-arch images shipped in 0.3.' '' || return 1

  # A listed path that does not exist is a no-op, not a setup error — the scan
  # must not exit 2 just because an opt-in file was renamed.
  extra_case "readme-missing-path-is-noop" expect-pass \
    'Multi-arch images shipped in 0.3.' "$tmp/no-such-README.md" || return 1

  # An extra file is NOT subject to the declaration ratchet. It has no front
  # matter and no sidebar entry, so demanding `documentedFor` on it would be a
  # question nobody can answer — and the ratchet's orphan-entry branch walks
  # the baseline, so a README silently dragged into either list would red the
  # gate permanently. Run with a real (empty) baseline so the ratchet is armed.
  local rx_dir="$tmp/xf-ratchet-exempt"
  mkdir -p "$rx_dir/docs/features"
  cp "$docs/overview/roadmap.md" "$rx_dir/docs/"
  printf -- '---\ntitle: Sharing\ndocumentedFor: "0.2"\n---\n\nShare links.\n' \
    > "$rx_dir/docs/features/page.md"
  printf 'Multi-arch images shipped in 0.2.\n' > "$rx_dir/README.md"
  printf "$empty_baseline_contents" > "$rx_dir/baseline.txt"
  if run_scan "$rx_dir/docs/roadmap.md" "$rx_dir/docs" "$rx_dir/baseline.txt" "" \
      "$rx_dir/README.md" >/dev/null 2>&1; then
    echo "SELF-TEST OK: extra-file is exempt from the declaration ratchet."
  else
    echo "SELF-TEST FAILED: the ratchet demanded a declaration for an extra file." >&2
    return 1
  fi

  # -- Declaration coverage ratchet (#2846) ----------------------------------
  # The hole the two checks above cannot see: a page that documents unreleased
  # behavior in plain present tense and declares NOTHING. Three occurrences so
  # far (#807, #2608, #2846). These cases assert the ratchet arms on the edit.
  ratchet_case() { # ratchet_case <name> <expect-pass|expect-fail> <setup-fn>
    local name="$1" expect="$2" setup="$3"
    local dir="$tmp/rt-$name"
    mkdir -p "$dir/features"
    cp "$docs/overview/roadmap.md" "$dir/"
    "$setup" "$dir"
    if run_scan "$dir/roadmap.md" "$dir" "$dir/baseline.txt" >/dev/null 2>&1; then
      if [ "$expect" = "$expect_pass_val" ]; then
        echo "SELF-TEST OK: ratchet $name accepted."
      else
        echo "SELF-TEST FAILED: ratchet $name was accepted and should not be." >&2
        return 1
      fi
    else
      if [ "$expect" = "$expect_fail_val" ]; then
        echo "SELF-TEST OK: ratchet $name correctly rejected."
      else
        echo "SELF-TEST FAILED: ratchet $name was rejected and should not be." >&2
        return 1
      fi
    fi
  }

  # A behavior page with no documentedFor, recorded exactly as it stands.
  _rt_recorded() {
    printf 'Click **Share** to generate a public link.\n' > "$1/features/page.md"
    printf '# baseline\nfeatures/page.md %s\n' "$(file_hash "$1/features/page.md")" \
      > "$1/baseline.txt"
  }
  ratchet_case "recorded-unchanged" expect-pass _rt_recorded || return 1

  # The whole point: the SAME page, edited. The edit is what arms the gate.
  _rt_edited() {
    _rt_recorded "$1"
    printf 'Click **Share** to generate a public link.\nNow with cross-program search.\n' \
      > "$1/features/page.md"
  }
  ratchet_case "recorded-then-edited" expect-fail _rt_edited || return 1

  # A brand-new behavior page that declares nothing and was never recorded.
  _rt_unrecorded() {
    printf 'Click **Share** to generate a public link.\n' > "$1/features/page.md"
    printf "$empty_baseline_contents" > "$1/baseline.txt"
  }
  ratchet_case "unrecorded" expect-fail _rt_unrecorded || return 1

  # Declaring a version is the way OUT of the baseline -- and a page must not be
  # in both, or the entry rots into a permanent allowlist line.
  _rt_declared_clean() {
    printf -- '---\ntitle: Sharing\ndocumentedFor: "0.2"\n---\n\nShare links.\n' \
      > "$1/features/page.md"
    printf "$empty_baseline_contents" > "$1/baseline.txt"
  }
  ratchet_case "declared-not-in-baseline" expect-pass _rt_declared_clean || return 1

  _rt_declared_stale_entry() {
    printf -- '---\ntitle: Sharing\ndocumentedFor: "0.2"\n---\n\nShare links.\n' \
      > "$1/features/page.md"
    printf '# baseline\nfeatures/page.md %s\n' "$(file_hash "$1/features/page.md")" \
      > "$1/baseline.txt"
  }
  ratchet_case "declared-with-stale-entry" expect-fail _rt_declared_stale_entry || return 1

  # A line for a page that no longer exists is dead weight.
  _rt_orphan_entry() {
    printf '# baseline\nfeatures/gone.md deadbeef\n' > "$1/baseline.txt"
  }
  ratchet_case "orphan-baseline-entry" expect-fail _rt_orphan_entry || return 1

  # -- overview/ is inside the ratchet, minus roadmap.md (#2893) --------------
  # overview/ was outside DECLARATION_DIRS until #2893, which meant the one
  # document this gate treats as its source of truth was the one document it
  # could not see. roadmap.md itself stays exempt: it describes Underway and
  # Planned versions in every section by design, so a hash entry for it would
  # only mean re-baselining on every roadmap edit.
  #
  # These cases pass the roadmap at its real relative path so the exemption is
  # exercised against the same string declaration_pages() emits.
  ratchet_overview_case() { # <name> <expect-pass|expect-fail> <setup-fn>
    local name="$1" expect="$2" setup="$3"
    local dir="$tmp/rto-$name"
    mkdir -p "$dir/overview"
    cp "$docs/overview/roadmap.md" "$dir/overview/"
    "$setup" "$dir"
    if run_scan "$dir/overview/roadmap.md" "$dir" "$dir/baseline.txt" >/dev/null 2>&1; then
      if [ "$expect" = "$expect_pass_val" ]; then
        echo "SELF-TEST OK: ratchet $name accepted."
      else
        echo "SELF-TEST FAILED: ratchet $name was accepted and should not be." >&2
        return 1
      fi
    else
      if [ "$expect" = "$expect_fail_val" ]; then
        echo "SELF-TEST OK: ratchet $name correctly rejected."
      else
        echo "SELF-TEST FAILED: ratchet $name was rejected and should not be." >&2
        return 1
      fi
    fi
  }

  # roadmap.md declares nothing and is in no baseline — and must stay accepted.
  _rt_roadmap_exempt() {
    printf "$empty_baseline_contents" > "$1/baseline.txt"
  }
  ratchet_overview_case "overview-roadmap-exempt" expect-pass _rt_roadmap_exempt || return 1

  # Any OTHER overview page that declares nothing and was never recorded fails.
  _rt_overview_unrecorded() {
    printf 'TruePPM federates login with Authelia, Okta, Auth0, and Entra ID.\n' \
      > "$1/overview/sso.md"
    printf "$empty_baseline_contents" > "$1/baseline.txt"
  }
  ratchet_overview_case "overview-unrecorded" expect-fail _rt_overview_unrecorded || return 1

  # A page named in DECLARATION_EXTRA_PAGES sits at the docs ROOT, so the
  # directory walk cannot see it (#3336). These two cases pin that the
  # root-level opt-in is wired to the same ratchet the directories get: an
  # unrecorded extra page must fail, and a recorded one must pass. Without them
  # a typo in the variable would silently un-cover the-story.md — the page whose
  # dead sign-in instructions are why the mechanism exists.
  _rt_extra_unrecorded() {
    printf 'Sign in as `atlas-alex` and walk the story.\n' > "$1/the-story.md"
    printf "$empty_baseline_contents" > "$1/baseline.txt"
  }
  ratchet_overview_case "extra-page-unrecorded" expect-fail _rt_extra_unrecorded || return 1

  _rt_extra_recorded() {
    printf 'Sign in as `atlas-alex` and walk the story.\n' > "$1/the-story.md"
    printf '# baseline\nthe-story.md %s\n' "$(file_hash "$1/the-story.md")" \
      > "$1/baseline.txt"
  }
  ratchet_overview_case "extra-page-recorded" expect-pass _rt_extra_recorded || return 1

  # architecture/ and index.mdx joined at #4074: an undeclared, unbaselined page
  # in either must fail, so a typo in the variables cannot silently un-cover them.
  _rt_arch_unrecorded() {
    mkdir -p "$1/architecture"
    printf 'The API fans board events out over WebSockets.\n' > "$1/architecture/sync.md"
    printf "$empty_baseline_contents" > "$1/baseline.txt"
  }
  ratchet_overview_case "architecture-unrecorded" expect-fail _rt_arch_unrecorded || return 1

  _rt_index_unrecorded() {
    printf -- '---\ntitle: TruePPM\n---\nTruePPM does everything.\n' > "$1/index.mdx"
    printf "$empty_baseline_contents" > "$1/baseline.txt"
  }
  ratchet_overview_case "index-mdx-unrecorded" expect-fail _rt_index_unrecorded || return 1

  # And a root page NOT named in DECLARATION_EXTRA_PAGES stays out of scope —
  # the opt-in must be a list, not a sweep of the docs root.
  _rt_extra_out_of_scope() {
    printf 'TruePPM, Inc. was founded to fix P3M tooling.\n' > "$1/about.md"
    printf "$empty_baseline_contents" > "$1/baseline.txt"
  }
  ratchet_overview_case "extra-page-out-of-scope" expect-pass _rt_extra_out_of_scope || return 1

  # -- Sidebar badge pairing (#2908) ------------------------------------------
  # A declaration plus a banner tells a reader the page is unreleased only after
  # they open it. These cases assert the nav says it too, and — the branch that
  # matters — that the badge cannot outlive the release, which is the failure a
  # tag actually produces. `getting-started/` because that is BADGE_DIRS.
  badge_case() { # badge_case <name> <expect-pass|expect-fail> <page-fm> <sidebar-entry>
    local name="$1" expect="$2" fm="$3" entry="$4" case_tags="${5:-}"
    local dir="$tmp/bg-$name"
    mkdir -p "$dir/getting-started"
    cp "$docs/overview/roadmap.md" "$dir/"
    printf '%s\n' "$fm" > "$dir/getting-started/page.md"
    printf 'export default { sidebar: [ { label: "Getting Started", items: [ %s ] } ] };\n' \
      "$entry" > "$dir/astro.config.mjs"
    if run_scan "$dir/roadmap.md" "$dir" "" "$dir/astro.config.mjs" "" "$case_tags" >/dev/null 2>&1; then
      if [ "$expect" = "$expect_pass_val" ]; then
        echo "SELF-TEST OK: badge $name accepted."
      else
        echo "SELF-TEST FAILED: badge $name was accepted and should not be." >&2
        return 1
      fi
    else
      if [ "$expect" = "$expect_fail_val" ]; then
        echo "SELF-TEST OK: badge $name correctly rejected."
      else
        echo "SELF-TEST FAILED: badge $name was rejected and should not be." >&2
        return 1
      fi
    fi
  }

  local unshipped_page shipped_page plain_page
  unshipped_page='---
title: Try it
documentedFor: "0.3"
---

:::note[Ships in 0.3]
Not in the latest release.
:::'
  shipped_page='---
title: Try it
documentedFor: "0.2"
---

Available today.'
  plain_page='---
title: Try it
---

Available today.'

  badge_case "unshipped-badged" expect-pass "$unshipped_page" \
    '{ slug: "getting-started/page", badge: { text: "0.3", variant: "caution" } }' || return 1

  badge_case "unshipped-unbadged" expect-fail "$unshipped_page" \
    '{ slug: "getting-started/page" }' || return 1

  badge_case "badge-disagrees-with-declaration" expect-fail "$unshipped_page" \
    '{ slug: "getting-started/page", badge: { text: "0.4", variant: "caution" } }' || return 1

  # A prerelease suffix on a bare declaration is a different target, not a match.
  badge_case "badge-suffix-on-bare-declaration" expect-fail "$unshipped_page" \
    '{ slug: "getting-started/page", badge: { text: "0.3-beta.2", variant: "caution" } }' || return 1

  badge_case "badged-page-declares-nothing" expect-fail "$plain_page" \
    '{ slug: "getting-started/page", badge: "0.3" }' || return 1

  # THE release case: 0.2 has shipped, so the badge is now a false "not yet".
  # This is the branch that reds on the tag and forces the badge off with the
  # callout, instead of leaving the nav understating the product.
  badge_case "badge-outlived-its-release" expect-fail "$shipped_page" \
    '{ slug: "getting-started/page", badge: { text: "0.2", variant: "caution" } }' || return 1

  # A full target (#3229): declaration, banner and badge hold together until a tag
  # at or past it, although 0.2 itself is already Shipped.
  local target_page bare_banner_page target_badge
  target_page='---
title: Try it
documentedFor: "0.2.0-beta.2"
---

:::note[Ships in 0.2.0-beta.2]
Not in the latest release.
:::'
  bare_banner_page='---
title: Try it
documentedFor: "0.2.0-beta.2"
---

:::note[Ships in 0.2]
Not in the latest release.
:::'
  target_badge='{ slug: "getting-started/page", badge: { text: "0.2.0-beta.2", variant: "caution" } }'
  badge_case "full-target-pending" expect-pass "$target_page" "$target_badge" v0.2.0-beta.1 || return 1
  badge_case "full-target-released" expect-fail "$target_page" "$target_badge" v0.2.0-beta.2 || return 1
  badge_case "full-target-passed" expect-fail "$target_page" "$target_badge" v0.2.0 || return 1
  badge_case "full-target-unbadged" expect-fail "$target_page" \
    '{ slug: "getting-started/page" }' v0.2.0-beta.1 || return 1
  badge_case "full-target-badged-bare" expect-fail "$target_page" \
    '{ slug: "getting-started/page", badge: { text: "0.2", variant: "caution" } }' v0.2.0-beta.1 || return 1
  badge_case "full-target-bare-banner" expect-fail "$bare_banner_page" "$target_badge" v0.2.0-beta.1 || return 1

  # A non-version badge is somebody else's convention, not this gate's business.
  badge_case "non-version-badge-ignored" expect-pass "$plain_page" \
    '{ slug: "getting-started/page", badge: "New" }' || return 1

  # A badge on a slug with no page at all is a nav entry pointing at nothing.
  badge_case "badged-slug-has-no-page" expect-fail "$plain_page" \
    '{ slug: "getting-started/gone", badge: "0.3" }' || return 1

  # A section landing page resolves through <slug>/index.md. `{ slug: "overview" }`
  # is a real entry in the config, so a resolver that only tried <slug>.md would
  # report "no page found" the moment anyone badged one -- a false red on a
  # config nobody touched.
  local idx_dir="$tmp/bg-index"
  mkdir -p "$idx_dir/getting-started/section"
  cp "$docs/overview/roadmap.md" "$idx_dir/"
  printf '%s\n' "$unshipped_page" > "$idx_dir/getting-started/section/index.md"
  printf 'export default { sidebar: [ { label: "GS", items: [ { slug: "getting-started/section", badge: { text: "0.3", variant: "caution" } } ] } ] };\n' \
    > "$idx_dir/astro.config.mjs"
  if run_scan "$idx_dir/roadmap.md" "$idx_dir" "" "$idx_dir/astro.config.mjs" >/dev/null 2>&1; then
    echo "SELF-TEST OK: badge resolves a section index page."
  else
    echo "SELF-TEST FAILED: badge check could not resolve <slug>/index.md." >&2
    return 1
  fi

  # Scope: BADGE_DIRS is getting-started, so an undeclared-badge page in another
  # tree must NOT be demanded. 60 pages under features/ + administration/ ride
  # on this staying true — if it ever stops, the gate reds on all of them.
  local scope_dir="$tmp/bg-scope"
  mkdir -p "$scope_dir/features"
  cp "$docs/overview/roadmap.md" "$scope_dir/"
  printf '%s\n' "$unshipped_page" > "$scope_dir/features/page.md"
  printf 'export default { sidebar: [ { label: "Features", items: [ { slug: "features/page" } ] } ] };\n' \
    > "$scope_dir/astro.config.mjs"
  if run_scan "$scope_dir/roadmap.md" "$scope_dir" "" "$scope_dir/astro.config.mjs" >/dev/null 2>&1; then
    echo "SELF-TEST OK: badge scope respected outside BADGE_DIRS."
  else
    echo "SELF-TEST FAILED: badge check fired outside BADGE_DIRS." >&2
    return 1
  fi

  # The parser's own failure mode: a config it cannot read must ERROR, not pass
  # silently. A zero-entry parse reading as "no violations" is how this whole
  # class of gate dies quietly when the config moves to autogenerate.
  local empty_dir="$tmp/bg-empty"
  mkdir -p "$empty_dir/getting-started"
  cp "$docs/overview/roadmap.md" "$empty_dir/"
  printf 'export default { sidebar: [ { label: "X", autogenerate: { directory: "x" } } ] };\n' \
    > "$empty_dir/astro.config.mjs"
  if run_scan "$empty_dir/roadmap.md" "$empty_dir" "" "$empty_dir/astro.config.mjs" >/dev/null 2>&1; then
    echo "SELF-TEST FAILED: a sidebar with zero parsed entries was accepted." >&2
    return 1
  else
    echo "SELF-TEST OK: unparseable sidebar correctly errored."
  fi

  return 0
}

main() {
  if [ "${1:-}" = "--self-test" ]; then
    self_test
    return $?
  fi
  cd "$REPO_ROOT"
  local roadmap="${ROADMAP_OVERRIDE:-$ROADMAP_DEFAULT}"
  local docs_root="${DOCS_ROOT_OVERRIDE:-$DOCS_ROOT_DEFAULT}"
  local baseline="${BASELINE_OVERRIDE:-$BASELINE_DEFAULT}"
  local sidebar="${SIDEBAR_OVERRIDE:-$SIDEBAR_DEFAULT}"
  local extra="${EXTRA_SCAN_OVERRIDE-$EXTRA_SCAN_DEFAULT}"
  if [ "${1:-}" = "--update-baseline" ]; then
    update_baseline "$docs_root" "$baseline"
    return $?
  fi
  # Git tags for the pinned-latest check (#4106). A tagless checkout (the
  # alpine lint job has no git; a shallow clone may have none) skips that check
  # with a notice rather than failing every pipeline on a missing input.
  local tags=""
  tags="$(git -C "$REPO_ROOT" tag -l 2>/dev/null || true)"
  if [ -z "$(printf '%s' "$tags" | newest_tag)" ]; then
    echo "NOTE: no version tags visible to git; skipping the pinned \"latest release\" check." >&2
    tags=""
  fi
  run_scan "$roadmap" "$docs_root" "$baseline" "$sidebar" "$extra" "$tags" "${FWD_WAIVERS_OVERRIDE-$FWD_WAIVERS_DEFAULT}"
}

main "$@"
