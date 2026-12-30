#!/usr/bin/env bash
# scripts/check-design-system-v2.sh — Design System v2 conformance gate (ADR-0126).
#
# This is the enforcement mechanism for the design system's hard rules (ADR-0126).
# Author new UI from the `brand` skill (.claude/skills/brand/SKILL.md): shell v2's p1
# token family is the current system (ADR-1298, ADR-1774), and
# docs/design/v2-golden-standard.md describes the v1 shell only. This gate blocks the
# design-drift antipatterns ADR-0126 forbids. The maintained registry of what this gate enforces,
# with each check's mode (ratchet vs zero tolerance), is the table in ADR-0653 ("Registry of
# check-design-system-v2.sh checks"); ADR-0126 §5 is the original four-check decision, kept
# as history. Add, remove, or change the mode of a check -> update that table in the same
# commit (do not advertise a check there that this script does not actually run).
#
#   1. arbitrary Tailwind color VALUE classes — e.g. `bg-[#7C3AED]`, `text-[#abc]` —
#      which bypass the token system entirely. RATCHET against a committed baseline.
#   2. raw hex color literals in component source — rule 8 ("no custom hex in
#      components"). Only hex in a COLOR context is counted: quoted (`'#f59e0b'`),
#      inside a Tailwind arbitrary value (`bg-[#7C3AED]`), or a CSS value after a
#      colon (`stroke: #fff`). A `#1236`-style issue reference is deliberately NOT
#      counted — not when bare, and (since #2651) not when it sits right after a
#      quote or colon either, which is where the last of the false positives hid.
#      This is the fix for the false-positive class that made the gate a moving
#      target: every `#NNNN` issue ref in a comment used to inflate the count and
#      fail unrelated MRs (see the "issue N" rewrites in git history). The tree
#      carries pre-existing debt, so this is a RATCHET: the count may not exceed the
#      baseline. New code adds zero; debt only trends down.
#   3. off-token box-shadow — named `shadow-{sm,md,lg,...}` utilities AND arbitrary
#      `shadow-[...]` values. The v2 standard is borders-over-shadows; `shadow-card`
#      / `shadow-pop` (the reserved pop-surface tokens) are NOT matched here. RATCHET.
#   3b. inline `rgba(0,0,0,α)` color values — the "black on blue" antipattern
#      (issue 1638): a fixed black value that renders invisible on the dark navy
#      surfaces. The #-hex ratchet (check 2) does not see these. RATCHET.
#   4b. sub-floor type outside the sanctioned carve-outs — every `text-[Npx]` below
#      the text-xs/12px floor (rule 50). `features/settings/` may use 10px/11px
#      (rule 118) and the global StatusBar may use 11px (rule 45); `text-[9px]` or
#      smaller is prohibited ANYWHERE. RATCHET: two decorative, `aria-hidden`
#      occurrences predate the check (see BASELINE_TINY_TEXT). New code adds zero
#      (#2433). The 11px case was UNMATCHABLE by this pattern until #2858.
#   4d. a resting `bg-semantic-{state}/N` opacity tint where rule 8b requires the
#      pre-computed `-bg` token — the two are different HUES, not different alphas
#      (see sem_tint_offenders). Interaction-state washes (`hover:`, `focus:`, …)
#      are legitimate opacity and are stripped before counting. ZERO TOLERANCE
#      (#2858); the check did not exist before it.
#   4e. a query destructure taking `isLoading` but never `error`/`isError`, which
#      renders a failed fetch as an empty surface (rule 246). RATCHET — the "is this
#      a primary surface?" judgement is not mechanizable, but the population size is,
#      and nobody was counting it across #1764/#1937/#1942/#2858.
#   4f. a `data`-only query destructure whose value gates a loading skeleton (rule
#      246, the half 4e cannot see). 4e keys on `isLoading`, so `const { data: ws } =
#      useWorkspaceSettings()` is invisible to it even when `ws === undefined` gates
#      an `animate-pulse` early return — and unlike `isLoading`, that term never
#      clears on a failed GET, so the page pulses forever. ZERO TOLERANCE (#3351):
#      the tree holds none, and a skeleton gated on an error-blind query value has
#      no "the parent owns the error" defence to weigh.
#   4c. a bare text node as a `<Suspense fallback>` — rule 248 wants a skeleton that
#      mirrors the surface's shape, never a naked "Loading…" line, so the layout
#      does not jump when the chunk lands. ZERO TOLERANCE (#2431/#2433).
#   4. dark-chrome-on-light — a hardcoded dark navy SURFACE on the shell chrome that
#      is not `dark:`-gated, i.e. the "dark sidebar on a light app" antipattern
#      (ADR-0126 §4). ZERO TOLERANCE: any occurrence fails. Chrome must use the
#      adaptive `bg-chrome-surface` token, never a raw dark fill.
#
# Counts (checks 1–3) are compared against committed baselines below. Lower a
# baseline whenever you remove violations (the gate will tell you to). You can never
# raise one without an explicit edit to this file landing in review — which is the point.
#
# Scope: packages/web/src, excluding tests/specs/stories and the token sources
# themselves (globals.css / tailwind.config.ts / brand/ are where tokens are
# DEFINED). Runs in `make lint` and the web:lint CI job.
#
# Usage:
#   scripts/check-design-system-v2.sh              # scan packages/web/src
#   scripts/check-design-system-v2.sh <root>       # scan <root> instead (self-test fixtures)
#   scripts/check-design-system-v2.sh --self-test  # prove the gate can still fail
#
# The optional <root> argument exists ONLY so the self-test can run this exact
# script against fixture directories — the alternative was copying the detection
# patterns into a test, which is a second copy that drifts. When a root is
# injected every ratchet floor drops to 0; see the note under the baselines.
set -euo pipefail

cd "$(dirname "$0")/.."

# Shared sed program: indent a block of offender/diagnostic output by 4 spaces
# for the echoed report, used by both the self-test probe below and every
# offender-count block in the real gate.
SED_INDENT4='s/^/    /'

# ── Self-test (#3195) ───────────────────────────────────────────────────────
# This gate carries two INTERNAL self-tests already (hex_pat_self_test,
# pipeline_self_test) and they are good ones — but both assert against string
# fixtures piped into the pattern, never against the gate's own exit code. A
# ratchet reports a count and compares it to a baseline; a pattern can be
# perfect and the gate still accept a violation because the floor is 124 and the
# violation is 1. Nothing here proved the END-TO-END verdict until now, which is
# why this script sat in check-gate-selftest-parity.sh's OPT_OUT list as
# hand-verified-once.
#
# Every case runs the REAL script against a fixture root, so there is no second
# copy of the detection patterns to drift out of sync with the gate.
if [ "${1:-}" = "--self-test" ]; then
  st_tmp="$(mktemp -d)"
  # shellcheck disable=SC2064  # expand now, not at trap time
  trap "rm -rf '$st_tmp'" EXIT
  st_rc=0
  # A CRASH IS NOT A REJECTION (#3351). This used to read any non-zero exit as
  # "correctly rejected", so when check 4f shelled out to a python3 that does not
  # exist in the `alpine:3.20` CI image, the gate died at 127 before running a single
  # check and three of seven fixtures reported OK — for a gate that had not run at
  # all. The four that failed were exactly the four expect-PASS cases, which is the
  # signature of a crash rather than of an over-matching pattern, and it cost a round
  # trip to tell those apart. So: require the gate to have produced its own count
  # line in BOTH directions (it is echoed after every count and before every verdict,
  # so its absence means the script never reached the verdict), and require exit 1 —
  # the gate's own failure code — rather than merely non-zero.
  st_probe() { # <name> <expect-pass|expect-fail> <dir>
    local st_out st_ec
    st_out="$(bash "$0" "$3" 2>&1)" && st_ec=0 || st_ec=$?
    if ! grep -q '^design-system-v2: ' <<<"$st_out"; then
      {
        echo "SELF-TEST FAILED: $1 — the gate exited $st_ec without producing its count line."
        echo "  It crashed instead of running (missing interpreter, syntax error, unset var). Output:"
        printf '%s\n' "$st_out" | sed "$SED_INDENT4"
      } >&2
      st_rc=1
      return
    fi
    if [ "$st_ec" -eq 0 ]; then
      if [ "$2" = "expect-pass" ]; then echo "SELF-TEST OK: $1 accepted."
      else echo "SELF-TEST FAILED: $1 was accepted and must not be." >&2; st_rc=1; fi
    elif [ "$st_ec" -eq 1 ]; then
      if [ "$2" = "expect-fail" ]; then echo "SELF-TEST OK: $1 correctly rejected."
      else echo "SELF-TEST FAILED: $1 was rejected and must not be." >&2; st_rc=1; fi
    else
      echo "SELF-TEST FAILED: $1 — the gate exited $st_ec, which is neither pass (0) nor a gate failure (1)." >&2
      st_rc=1
    fi
  }
  st_fixture() { # <name> -> creates $st_tmp/<name> (+ the shell subtree check 4 scans)
    mkdir -p "$st_tmp/$1/features/shell"
    printf '%s' "$st_tmp/$1"
  }

  # ACCEPT: on-token color and on-token shadow. `shadow-card` is the reserved
  # pop-surface token and must never be matched by the off-token shadow check.
  d="$(st_fixture ontoken)"
  {
    printf 'const cls = "rounded-lg border border-neutral-border bg-surface-1 shadow-card px-3";\n'
    printf 'const stroke = "var(--color-brand-600)";\n'
    printf 'const tint = "bg-semantic-warning-bg text-semantic-warning";\n'
  } > "$d/Widget.tsx"
  st_probe "on-token color + shadow-card" expect-pass "$d"

  # ACCEPT: issue references. This is the documented exemption (check 2 in the
  # header, #2651) and it is the one most likely to break silently — most issue
  # numbers are valid hex, so a regression here does not disarm the gate, it
  # makes it fail unrelated MRs until somebody deletes it. Bare, quote-adjacent
  # and colon-adjacent forms, which are the three the exemption covers.
  d="$(st_fixture issueref)"
  {
    printf '// plain bare ref #2640 in prose\n'
    printf '/* the "#2495 scope boundary" test */\n'
    printf '// That is deliberate: #1788 tuned the phone bar\n'
  } > "$d/Notes.tsx"
  st_probe "issue references (bare / quoted / after a colon)" expect-pass "$d"

  # REJECT: a raw hex color literal (check 2).
  d="$(st_fixture hex)"
  printf "const accent = '#f59e0b';\n" > "$d/Widget.tsx"
  st_probe "raw hex color literal" expect-fail "$d"

  # REJECT: a constant color literal in an inline style (check 3c, #4395). Uses rgb()
  # so check 2 (hex) cannot be what rejects it — this proves 3c fires on its own.
  d="$(st_fixture stylecolor)"
  printf "const el = <span style={{ background: m.accent, color: 'rgb(255, 255, 255)' }} />;\n" > "$d/Widget.tsx"
  st_probe "constant color literal in inline style" expect-fail "$d"

  # ACCEPT: a dynamic value and the rgb(var(--token)) form in a style property.
  d="$(st_fixture styletoken)"
  printf "const el = <span style={{ background: m.accent, color: 'rgb(var(--neutral-surface))' }} />;\n" > "$d/Widget.tsx"
  st_probe "dynamic + rgb(var(--token)) inline style" expect-pass "$d"

  # REJECT: an off-token shadow (check 3).
  d="$(st_fixture shadow)"
  printf 'const cls = "rounded-lg border border-neutral-border shadow-lg px-3";\n' > "$d/Widget.tsx"
  st_probe "off-token shadow utility" expect-fail "$d"

  # REJECT: a `data`-only query destructure gating a loading skeleton (check 4f,
  # #3351). This is the shape check 4e is structurally blind to — note the absence
  # of `isLoading` in the destructure, which is exactly why QUERY_ERROR_PAT does not
  # match it. If this case starts being ACCEPTED, the widening has been undone.
  d="$(st_fixture skeletonstall)"
  {
    printf 'export function Page() {\n'
    printf '  const { data: ws } = useWorkspaceSettings();\n'
    printf '  if (ws === undefined) {\n'
    printf '    return <div className="h-16 rounded-card motion-safe:animate-pulse" />;\n'
    printf '  }\n'
    printf '  return <div>{ws.name}</div>;\n'
    printf '}\n'
  } > "$d/Page.tsx"
  st_probe "data-only destructure gating a skeleton" expect-fail "$d"

  # ACCEPT: the fixed shape — the same guard, but the query reads isError and the
  # failure returns an error state above the skeleton. The negative direction
  # matters as much as the positive: a check that rejects everything is as useless
  # as one that rejects nothing, and would make every settings page unlandable.
  d="$(st_fixture skeletonhandled)"
  {
    printf 'export function Page() {\n'
    printf '  const { data: ws, isError: wsFailed, refetch } = useWorkspaceSettings();\n'
    printf '  if (wsFailed) {\n'
    printf '    return <QueryErrorState onRetry={() => void refetch()} />;\n'
    printf '  }\n'
    printf '  if (ws === undefined) {\n'
    printf '    return <div className="h-16 rounded-card motion-safe:animate-pulse" />;\n'
    printf '  }\n'
    printf '  return <div>{ws.name}</div>;\n'
    printf '}\n'
  } > "$d/Page.tsx"
  st_probe "data-only destructure with an isError branch" expect-pass "$d"

  # ACCEPT: a `data`-only destructure whose value is read in the RENDER BODY only,
  # never in the skeleton guard. A failed fetch degrades one value here instead of
  # stalling the surface, which is the documented near-miss shape (BoardView,
  # ScheduleView, Sidebar, …). Counting these would be noise and get the check
  # deleted, so the exclusion is asserted rather than left to the reader.
  d="$(st_fixture skeletonbodyonly)"
  {
    printf 'export function Page() {\n'
    printf '  const { data: ws } = useWorkspaceSettings();\n'
    printf '  const { isLoading, isError } = useThing();\n'
    printf '  if (isError) return <QueryErrorState />;\n'
    printf '  if (isLoading) {\n'
    printf '    return <div className="h-16 rounded-card motion-safe:animate-pulse" />;\n'
    printf '  }\n'
    printf '  return <div>{ws?.name ?? "—"}</div>;\n'
    printf '}\n'
  } > "$d/Page.tsx"
  st_probe "data-only destructure read only in the render body" expect-pass "$d"

  # REJECT: a hand-rolled role="switch" outside the shared Toggle (#4621).
  d="$(st_fixture rawswitch)"
  printf '%s\n' 'const el = <button role="switch" aria-checked={on} className="h-5 w-9" />;' > "$d/Widget.tsx"
  st_probe "hand-rolled role=switch" expect-fail "$d"

  # REJECT: a literal ⚠ glyph standing in for the house WarningIcon (#3864).
  d="$(st_fixture statusglyph)"
  printf '%s\n' 'const el = <span aria-hidden="true">⚠</span>;' > "$d/Widget.tsx"
  st_probe "literal warning glyph" expect-fail "$d"

  # ACCEPT: the glyph named in a comment, and the house icon.
  d="$(st_fixture statusglyphok)"
  printf '%s\n' '// the ⚠ glyph is replaced by WarningIcon' 'const el = <WarningIcon aria-hidden="true" />;' > "$d/Widget.tsx"
  st_probe "warning glyph named only in a comment" expect-pass "$d"

  [ "$st_rc" -eq 0 ] && echo "SELF-TEST: all cases passed."
  exit "$st_rc"
fi

# Scan root. Defaults to the web source tree; an argument overrides it so the
# self-test above can drive this script against fixtures (see Usage in header).
DS_V2_ROOT="${1:-}"
if [ -n "$DS_V2_ROOT" ] && [ ! -d "$DS_V2_ROOT" ]; then
  echo "ERROR: '$DS_V2_ROOT' is not a directory." >&2
  exit 2
fi
WEB_SRC="${DS_V2_ROOT:-packages/web/src}"
SHELL_SRC="$WEB_SRC/features/shell"

# ── Baselines (ratchet floors). See header. Drive these to zero over time. ──
# BASELINE_HEX counts hex literals in a COLOR context only (see hex_count and the
# header). Two re-baselines, both from removing `#NNNN` issue references that were
# never colors — the count is real hardcoded color literals, nothing else:
#   1195 → 129  the pattern gained its color-CONTEXT prefix (quote / `[` / `value:`).
#    121 →  118  the all-decimal branch gained a closing delimiter (#2651), dropping
#                the three refs that sat right after a colon. (129 → 121 in between
#                is genuine debt paid down by tokenizing colors.)
#    118 →  122  (#2727 pt.7) GanttRenderer.ts's deliveryScrum/deliveryKanban
#                entries — 2 new hues x {COLOR, COLOR_DARK} — for the delivery-
#                mode gutter/texture. Same accepted pattern as the file's
#                existing SAGE_600/SAGE_700/SAGE_400 palette constants: this is
#                a canvas ctx.fillStyle palette, not CSS-in-JS, so it cannot
#                consume a CSS custom property directly. deliveryScrum's hex
#                mirrors --violet/--agile (globals.css) exactly; deliveryKanban's
#                hex mirrors the new --teal/--kanban token added alongside it,
#                which ScheduleLegend.tsx's KanbanSwatch consumes directly (so
#                the arbitrary-color count below did NOT need a bump).
#    122 →  124  (#2738) GanttRenderer.ts's chipTextOnHighlight — the ink for a
#                pill filled with the sprint-window band's edge violet — in
#                {COLOR, COLOR_DARK}. It cannot fold into chipTextOnSurface: the
#                two coincide on the light and dark palettes but diverge under
#                forced-colors, where a Highlight-filled pill's only guaranteed
#                contrast partner is HighlightText. The band's own edge hue added
#                nothing here — sprintBandEdge consumes the VIOLET_600/VIOLET_400
#                constants deliveryScrum already uses, which is what makes the
#                band and the scrum bars inside it the same violet by
#                construction rather than by review.
#    122 →   99  (#1783) one phase/status palette: the board rail's own 8 hex and
#                the settings picker's second set (plus its names map) collapsed
#                into identityColors.ts PHASE_SWATCHES, which the board column settings
#                panel also reads in place of its own 8.
#     99 →   83  (#1783) the project-dot, program-accent and assignee-avatar palettes
#                moved into identityColors.ts (6 counted literals, on top of 10
#                of unrecorded slack).
BASELINE_HEX=83
BASELINE_ARBITRARY=4
BASELINE_SHADOW=0
# Inline `rgba(0,0,0,α)` color VALUES in component/style source. These bypass the
# hex ratchet (check 2 only matches #-hex) and are the "black on blue" antipattern
# when they land on a dark surface without a mode-aware counterpart (issue 1638 —
# the BurnChart grid stroke was one). RATCHET: the surviving occurrences are
# light-palette values with a COLOR_DARK counterpart, or textures on a *colored*
# bar/swatch that darken in both modes. New code must use a mode-aware token, so
# the count may not exceed the baseline.
# Dropped 8 → 5 when ProgramScheduleLegend / AllocationSpan / ResourceView's
# hatch fills moved to the mode-aware --hatch-limited-view /
# --allocation-partial-stripe* tokens (issue #1914); the remaining values are all in
# GanttRenderer.ts's light-only COLOR palette (each has a COLOR_DARK counterpart) or
# a fixed texture ink on a colored bar that reads in both modes.
# Rose 5 → 6 for the synced row-hover wash `rowHover` (#2096): a light-only COLOR
# value with its COLOR_DARK / forced-colors counterparts, same accepted pattern as
# its palette siblings (rowBandAlt / weekend / gridLine).
# Rose 6 → 7 for `deliveryTexture` (#2727 pt.7, delivery-mode gutter/texture): a
# light-only COLOR value (low-alpha black ink for the stripe/dot pattern) with a
# COLOR_DARK counterpart (rgba(255,255,255,0.14)) and a COLOR_FORCED counterpart
# (CanvasText) — same accepted pattern as rowHover above.
BASELINE_BLACK=7
# Constant color literals in an inline `style` / color property (check 3c, #4395).
# Check 2 already sees a quoted `'#fff'`, but it is one 124-wide ratchet, so two new
# `color: '#fff'` swatches were absorbed by the floor without a signal. This is the
# narrow, property-scoped version: `color|background|fill|stroke|...: '#hex'` or
# `rgb(r,g,b)`/`rgba(...)`. The sanctioned token form `rgb(var(--token))` is not
# matched (a digit must follow the paren). The 5 survivors are the user-configurable
# default column colors in hooks/useBoardConfig.ts (seed data for a per-column color
# picker, not themed chrome). Lower this when they move to tokens.
BASELINE_STYLE_COLOR=5
# Sub-floor type outside the sanctioned settings tree (check 4b). ZERO since #3475 —
# the ratchet is closed and this check is now zero-tolerance in everything but name.
# The two survivors this baseline was carrying were both DECORATIVE text inside an
# `aria-hidden` element (TaskSummaryStrip's 10px owner initials, ProgramIdentity-
# Square's 7px `xs-label` code), which is why they were tolerated rather than fixed
# — but `aria-hidden` licenses nothing about type a sighted user reads (rule 50), so
# both went: the strip's avatar grew to 24px and took `text-xs`, and the identity
# square's `xs-label` variant was deleted outright (the program name renders as
# adjacent text at both call sites, so the 7px glyphs were never the distinguishing
# signal they were added to be).
# NOTE the pattern this baseline counts has been widened TWICE, and neither widening
# moved the number on its own: #2858 taught it `text-[11px]` (see TINY_TEXT_PAT) and
# #3475 taught it DECIMALS. Both times the newly-visible sites were raised to
# `text-xs` in the same commit. Do not read an unchanged count as "nothing was wrong"
# — read it together with the pattern.
BASELINE_TINY_TEXT=0
# Unhandled query errors (rule 246, check 4e). 62 on `main` at #2858; RosterPage's
# fix takes it to 61, and #2998 (ResourceView + RecurrenceSection, the two sites that
# still spent a failed role read as a permission verdict) to 59, and #3298 (both
# methodology settings pages, which rendered a failed GET as a perpetual skeleton)
# to 57. RATCHET, not zero
# tolerance — see query_error_offenders for why the "is this a primary surface?"
# question is not decidable here, and why counting the population is the part that was
# actually missing.
# NOTE (#3472): this moved 57 -> 56 on the #3472 branch, and that gain was NOT
# that branch's: `origin/main` already counted 56, and the five real rule-246
# fixes #3472 landed in `SprintsView.tsx` moved this counter by ZERO. The check
# matches a *destructure* taking `isLoading` and never `error`/`isError`, and
# `SprintsView` passes whole query objects between components (`velocity:
# VelocityQuery`), which this pattern cannot see — the blind spot filed as #3351.
# So do not read a drop here as evidence that a specific branch fixed something;
# run the counter against an exported `origin/main` tree before claiming a gain.
# 55 -> 54 at #3351 (ProgramCalendarPage's `useProgram` destructure gained isError).
# This number was re-measured twice, and the first measurement was WRONG in exactly the
# way the note above warns about. The branch was cut when main counted 56; by the time
# the count was taken main had moved 16 commits and someone else's merge had already
# banked 56 -> 55, so "56 -> 55" would have credited this branch with a gain it did not
# make. Comparing an `origin/main` export against a branch is NOT apples-to-apples once
# main moves. The measurement that is: revert the single edited file inside the merged
# working tree and re-run — same tree, same git context, one file differing. That reads
# 55 with the file reverted and 54 with the fix, so the delta this branch owns is 1.
# #3351 also added check 4f below, which is what catches the OTHER destructure on that
# same page — the `data`-only one this counter is structurally unable to see.
# 54 -> 44 at #3542, which enumerated the full 54-site population (the count this
# ratchet had been holding flat since #3351) and fixed the ten genuinely
# user-reachable dead-ends in the Settings area and the app's own auth front door:
# the eight Workspace/Project settings pages whose `isLoading || !x` guard never
# clears on a failed GET (WorkspaceAttachmentsPage, WorkspaceCalendarPage,
# WorkspaceFeedbackPage, WorkspaceGroupsPage, ProjectLabelsPage, ProjectSharingPage,
# ProjectWorkflowPage's CadenceSection, DefaultMemberRoleSetting), plus
# router.tsx's RootRedirect and ProjectIndexRedirect — `/auth/me/` failing left the
# app's `/` front door reading "Taking you to your home screen…" forever with no
# retry, and the project-entry route rendering a blank pane inside the still-painted
# ProjectShell chrome. Measured inside THIS merged tree per the #3472 trap: `scripts/wt
# stash` to revert the ten edited files, re-run (reads 54), pop (reads 44) — not a
# comparison against a separately exported origin/main.
# The remaining 44 are triaged, not unreviewed: most read `data`/a list default
# defensively (an empty-state message rather than a stall) or are inline
# widgets/modals on a page whose siblings still work if the query fails. See
# issue #3542 for the full per-site disposition; #2861 is the parent meta-issue for
# the defect class itself.
BASELINE_QUERY_ERROR=42
# Hand-rolled `role="switch"` knobs (#4621). `features/settings/components/Toggle.tsx`
# is the one switch: five diverging copies (two sizes, three ring recipes) sat beside it
# and were folded in at #4621. These five remaining sites (board settings, sprint
# close-out, resources, oversight consent, user notification prefs) are NOT reviewed
# conversions — each is a different control shape — so they are baselined, not blessed.
# Lower this as they migrate; a NEW raw switch fails the gate.
BASELINE_RAW_SWITCH=5

# Under an injected scan root every ratchet floor is 0. The baselines above are
# THIS TREE's grandfathered debt and mean nothing against an arbitrary
# directory — and leaving them in place is precisely what would make the
# self-test vacuous: a planted hex literal is hex=1, comfortably under 124, so
# the gate would ACCEPT the violation while appearing to have run. The
# zero-tolerance checks (dark-chrome, bare-suspense, semantic-tint) need no
# adjustment; they already have no floor.
if [ -n "$DS_V2_ROOT" ]; then
  BASELINE_HEX=0
  BASELINE_ARBITRARY=0
  BASELINE_SHADOW=0
  BASELINE_BLACK=0
  BASELINE_STYLE_COLOR=0
  BASELINE_TINY_TEXT=0
  BASELINE_QUERY_ERROR=0
  BASELINE_RAW_SWITCH=0
fi

EXCLUDE='\.test\.|\.spec\.|\.stories\.'

# A hex COLOR literal, as it actually appears in TSX/CSS-in-JS. Every branch shares
# the same PREFIX — the `#` is preceded by a string quote (' " `), a Tailwind
# arbitrary-value `[`, or a CSS `value:` colon — and then splits on a single
# question: does the run contain a letter?
#
#   HEX_LETTER_PAT — the run has an `a-f`, so it CANNOT be an issue number. Ends at
#                    a word boundary, exactly as this check always did.
#   HEX_DECIMAL_PAT — the run is all digits, so `#2495` is ambiguous: a valid RGBA
#                    shorthand and a plausible issue number. Only here is a CLOSING
#                    delimiter required — a quote/bracket/paren/brace, `;` or `,`,
#                    or end of line; whitespace counts only before a digit or `!`,
#                    which keeps `#123456 0%` and `#123456 !important`.
#
# Why the split. The prefix alone was not enough: it skips a BARE `#1236` issue
# reference, but a quote- or colon-adjacent one — `the "#2495 scope boundary" test`,
# or `deliberate: #1788 tuned …` — still matched, because most issue numbers are
# valid hex. That failed MRs which added no color at all and sent the reader hunting
# for one (#2651).
#
# Requiring a closing delimiter of EVERY run was the first attempt, and it was WRONG:
# it dropped `stroke: #abcdef inherit;` and `background: #0e1626 url(…)`, which the
# old word-boundary caught — a genuine hole in the ratchet, since a new hardcoded
# color could then be merged just by leaving it unquoted. Letters are the honest
# discriminator: an issue reference is decimal, always. So only the decimal branch
# pays the stricter test, and no letter-bearing color loses coverage.
#
# Residual, accepted: an ALL-DECIMAL color that is both unquoted and followed by a
# word — `color: #123456 inherit` — is not counted. That is the unavoidable price of
# excluding `deliberate: #1788 tuned`; the two are textually identical. Quoted and
# Tailwind forms, which dominate this codebase, are unaffected.
#
# Separately, the PREFIX is conservative: a `#` reached from neither quote, bracket,
# nor colon (say `border: 1px solid #ccc`) is not counted at all. That under-count
# predates #2651 and is unchanged by it; widening the prefix is separate work and
# would need its own re-baseline.
#
# NOTE the `]` sits FIRST in the closing bracket expression. POSIX ERE gives `\` no
# special meaning inside `[...]`, so the intuitive `[...\]}]` does not escape it —
# the class ends at that `]` and the rest leaks into the pattern, which silently
# matches nothing and reports hex=0. Leading `]` is the only portable spelling.
HEX_LETTER_PAT='(["'\''`[]|:[[:space:]]*)#[0-9a-fA-F]{0,7}[a-fA-F][0-9a-fA-F]{0,7}\b'
HEX_DECIMAL_PAT='(["'\''`[]|:[[:space:]]*)#[0-9]{3,8}([]"'\''`);,}]|[[:space:]]+[0-9!]|$)'
HEX_COLOR_PAT="$HEX_LETTER_PAT|$HEX_DECIMAL_PAT"

# Self-test: a ratchet whose pattern matches nothing reports 0 and PASSES, so a
# malformed pattern disarms this check silently instead of failing it. That is not
# hypothetical — the `\]` bracket bug above did exactly that during #2651, and the
# run looked clean. Assert both directions on fixtures before counting anything.
hex_pat_self_test() {
  local s rc=0
  # MUST match — a real literal in each supported context. The unquoted-then-word
  # cases (`#abcdef inherit`, `#0e1626 url(…)`) are the regression a closing-delimiter
  # requirement introduced during #2651; they are fixtures so it cannot come back.
  for s in "const c = '#f59e0b';" '<div className="bg-[#7C3AED]">' '  stroke: #fff;' \
           '  color: #1A1917,' '  color: #fff !important;' '  stroke: #abcdef inherit;' \
           '  background: #0e1626 url(/x.png);' '  border-bottom: #ccc solid;' \
           '  color: #123456;'; do
    grep -qE "$HEX_COLOR_PAT" <<<"$s" || { echo "::error:: hex pattern MISSED a color: $s" >&2; rc=1; }
  done
  # MUST NOT match — issue references, the false-positive class this pattern exists
  # to exclude. A bare ref, and the quote/colon-adjacent forms that #2651 fixed.
  for s in '// plain bare ref #2640 in prose' '/* the "#2495 scope boundary" test */' \
           'That is deliberate: #1788 tuned the phone bar'; do
    grep -qE "$HEX_COLOR_PAT" <<<"$s" && { echo "::error:: hex pattern COUNTED an issue ref: $s" >&2; rc=1; }
  done
  return $rc
}
if ! hex_pat_self_test; then
  echo "design-system-v2: HEX_COLOR_PAT is broken — refusing to report a count it cannot be trusted to produce." >&2
  exit 1
fi

# grep wrapper for the count pipelines below. grep exits 1 on "no match", which
# under `set -euo pipefail` would kill the gate the moment a count legitimately
# reaches zero — exactly the state this gate exists to ratchet toward. Treat
# exit 1 as a clean empty result, but still propagate a real grep error (>=2) so
# a broken pattern fails loudly rather than silently counting zero. The
# over-baseline `fail=1` comparison below is unchanged — enforcement is intact.
# shellcheck source-path=SCRIPTDIR source=lib/git-ignored.sh
. "$(cd "$(dirname "$0")" && pwd)/lib/git-ignored.sh"

# Recursive forms enumerate files, so they must not report a path git ignores
# (#3178) — a gitignored `src/**/dist/*.tsx` used to count against the ratchet
# and red `make pre-push` on a file CI never sees. The stdin forms (-E, -vE)
# filter a pipeline whose paths were already filtered upstream, so they are
# left alone; the brace group preserves grep's no-match exit either way.
g() {
  case "${1:-}" in
    -*r*) { grep "$@" || [ "$?" -eq 1 ]; } | drop_ignored_lines ;;
    *)    grep "$@" || [ "$?" -eq 1 ] ;;
  esac
}

STYLE_COLOR_PAT="\\b(color|backgroundColor|background|borderColor|borderTopColor|borderBottomColor|borderLeftColor|borderRightColor|outlineColor|fill|stroke|caretColor|accentColor)[[:space:]]*:[[:space:]]*['\"\`](#[0-9a-fA-F]{3,8}\\b|rgba?[(][[:space:]]*[0-9])"
style_color_offenders() {
  g -rInE "$STYLE_COLOR_PAT" "$WEB_SRC" --include="*.tsx" --include="*.ts" 2>/dev/null | g -vE "$EXCLUDE"
}

hex_count() {
  g -rIE "$HEX_COLOR_PAT" "$WEB_SRC" --include="*.tsx" --include="*.ts" 2>/dev/null \
    | g -vE "$EXCLUDE" | wc -l | tr -d ' '
}
arbitrary_count() {
  g -rIE "(bg|text|border|ring|fill|stroke|from|to|via|divide|outline|decoration|shadow)-\[#" \
    "$WEB_SRC" --include="*.tsx" --include="*.ts" 2>/dev/null | g -vE "$EXCLUDE" | wc -l | tr -d ' '
}
# Named shadow utilities + any arbitrary shadow-[...]. Excludes the reserved
# `shadow-card` / `shadow-pop` pop-surface tokens (those are the sanctioned form).
shadow_count() {
  g -rIE "\bshadow-(sm|md|lg|xl|2xl|inner)\b|shadow-\[" \
    "$WEB_SRC" --include="*.tsx" --include="*.ts" 2>/dev/null | g -vE "$EXCLUDE" | wc -l | tr -d ' '
}
# Inline rgba(0,0,0,α) color VALUES (numeric alpha, so prose comments that write
# `rgba(0,0,0,…)` with an ellipsis are not counted). See BASELINE_BLACK.
black_rgba_count() {
  g -rIE "rgba\(0, ?0, ?0, ?[0-9]?\.[0-9]" \
    "$WEB_SRC" --include="*.tsx" --include="*.ts" 2>/dev/null | g -vE "$EXCLUDE" | wc -l | tr -d ' '
}
# Sub-floor type. The type floor is `text-xs` (12px, rule 50), so EVERY arbitrary
# pixel size below it is matched — 0–11px, whole or fractional. ONE named carve-out
# is left: `features/settings/` may use 10px/11px (rule 118's compact-admin density),
# floor included, so `text-[10.5px]` is fine there and `text-[9.5px]` is not.
# `text-[9px]` and below are prohibited everywhere, settings included. All are a WCAG
# 1.4.3 risk, which is why the exception is a named tree, not per-component judgement.
#
# THE 11px HOLE (#2858). This pattern read `text-\[([0-9]|10)px\]` from the day it
# was written — a single digit, or the literal "10". It could not match `text-[11px]`
# in ANY file, in ANY tree, which is why that exact class needed six dedicated sweeps
# (#434, #650, #1023, #1229, #1332, #2043) and came back a seventh time with the gate
# reporting green throughout. The alternation now spells the two-digit cases out.
#
# THE DECIMAL HOLE (#3475). The #2858 widening fixed the two-digit case and left the
# FRACTIONAL one: `px\]` bound the digits directly to the unit, so `text-[10.5px]` and
# `text-[9.5px]` matched nothing either. Two shipped that way — MyWorkFocusCards'
# card eyebrow (the 10.5px the #3475 DOM walk measured on My Work) and QueueLayout's
# critical-path chip at 9.5px, which is below the floor in EVERY tree including
# settings. Same failure shape as the 11px hole, one character away, and it survived
# the sweep that closed it. `(\.[0-9]+)?` is now part of the pattern and of both
# fixture directions below.
# The self-test below exists because a widened pattern that silently narrows again is
# indistinguishable from a clean tree: this gate has already been that twice.
#
# THE INLINE-STYLE HOLE (#3506). The class pattern above cannot see type set as an
# inline style: `style={{ fontSize: 10 }}`, `fontSize: '10px'`, or a derived
# `fontSize: size * 0.42` (which resolved to 10.92px in settings and appears nowhere
# in source as a number). #3475 dropped the baseline to 0 and the number was only true
# for the class-shaped half; 13 inline sites, one of them 9px (prohibited in EVERY
# tree), sat behind it. Decision (#3506, option 1): a literal-only pattern for the
# inline form plus a derived-size form (`fontSize: <ident> * <n>`), so the fix is "use
# the Tailwind class", which this gate already sees. Option 2 (assert computed
# font-size in Playwright) is deferred until the class comes back a fourth time. What
# this STILL cannot see: a size computed through a helper/variable (`fontSize: px`),
# a CSS-variable size, or a value set in a stylesheet. Opt out a line with a trailing
# `tiny-text-ok: <reason>` comment — used only for SVG chart axis ticks, which are
# chart type, not DOM copy.
TINY_STYLE_PAT="fontSize: ?('?)(1[01]|[0-9])(\\.[0-9]+)?(px'|[,} ]|\$)|fontSize: ?[A-Za-z_.]+ ?\\* ?[0-9.]+|fontSize: [^,}]*[?:] ?(1[01]|[0-9])([,} ]|\$)"
TINY_TEXT_PAT="text-\\[(1[01]|[0-9])(\\.[0-9]+)?px\\]|$TINY_STYLE_PAT"
# Shared by the scan and its self-test so the two can never diverge. Input is
# `path:line:content` (grep -rIn form).
#   1. tests/specs/stories (the global EXCLUDE);
#   2. a line that STARTS as a comment — prose naming the class is documentation,
#      not a style (e.g. BulkEditSheet's "text-xs, not text-[11px]" rationale). A
#      className never begins a `//`, `*`, `/*` or `{/*` line, so this cannot mask
#      a real offender;
#   3. rule 118 — settings may use 10px/11px, fractions included (but not 9.x and
#      below: the settings floor is 10px, not "anything with a 1 in front").
# There is NO StatusBar carve-out. It had one for `text-[11px]` (rule 45) until
# #3475 raised the bar to `text-xs`: the exception bought a pixel of chrome
# quietness on the app's most persistent surface and cost a 1.4.4 risk. If a line
# below ever reintroduces it, that is a regression, not a re-grant.
tiny_text_filter() {
  g -vE "$EXCLUDE" \
    | g -vE "^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*|\{/\*)" \
    | g -vE "^$WEB_SRC/features/settings/.*(text-\[1[01](\.[0-9]+)?px\]|fontSize: ?'?1[01](\.[0-9]+)?(px'|[,} ]|\$))" \
    | g -vE "tiny-text-ok:"
}
tiny_text_offenders() {
  g -rInE "$TINY_TEXT_PAT" "$WEB_SRC" --include="*.tsx" --include="*.ts" 2>/dev/null \
    | tiny_text_filter
}

# Rule 8b: a semantic status tint is the pre-computed `bg-semantic-{state}-bg`
# token, never the opacity modifier `bg-semantic-{state}/N`. The two are NOT the
# same color with different alpha — verified against globals.css:
#   · warning  — base is `133 77 14` (#854D0E, the AA-safe *text* color) in light
#     and `250 204 21` (#FACC15, yellow) in dark, while --sem-warning-bg is
#     rgba(217,119,6,…) (#D97706 brand amber) light and rgba(251,146,60,…) (orange)
#     dark. A DIFFERENT HUE in BOTH modes. globals.css says so itself: "Brand amber
#     #D97706 lives only in --sem-warning-bg."
#   · on-track — base `49 111 87` (sage-700) vs --sem-on-track-bg rgba(62,140,109,…)
#     (#3E8C6D brand fill) in light: also a different RGB.
#   · at-risk / critical — same RGB, but the `-bg` alpha is mode-specific (e.g.
#     0.08 light / 0.15 dark) against the single fixed alpha a `/N` applies to both.
# So the modifier form silently renders the wrong color, not merely a weaker one.
#
# NO CHECK FOR THIS EXISTED (#2858) — the pattern reached 7 resting fills before a
# human read them off the tree by hand.
#
# What makes it decidable: an INTERACTION-STATE variant (`hover:`, `focus:`, …) IS
# legitimate opacity — a hover wash on a destructive text button, or `/90` darkening
# a solid critical button, are the codebase's normal idiom and rule 8b does not
# reach them (it governs resting badge/pill/card fills). Those variants are stripped
# first, so only a BARE, resting `bg-semantic-{state}/N` survives. On the tree at
# #2858 that separated exactly the 7 real offenders from 32 legitimate hover washes.
SEM_TINT_PAT='bg-semantic-(critical|warning|on-track|at-risk|success)/[0-9]'
SEM_TINT_VARIANT_STRIP='s/(hover|focus|focus-visible|focus-within|active|group-hover|group-focus|peer-hover|peer-focus|disabled|enabled|aria-[a-z-]+|data-\[[^]]*\]):bg-semantic-[a-z-]+\/[0-9]+//g'
sem_tint_filter() {
  g -vE "$EXCLUDE" | sed -E "$SEM_TINT_VARIANT_STRIP" | g -E "$SEM_TINT_PAT"
}
sem_tint_offenders() {
  g -rInE "$SEM_TINT_PAT" "$WEB_SRC" --include="*.tsx" --include="*.ts" 2>/dev/null \
    | sem_tint_filter
}

# Rule 246: a TanStack Query destructure that takes `isLoading` but never `error`
# or `isError` renders a failed fetch as an empty (or perpetually-skeletal) surface,
# indistinguishable from "nothing here yet".
#
# This is a RATCHET, and deliberately so. #1764 (Board/Overview), #1937 (SprintsView),
# #1942 (RiskRegisterView) and #2858 (RosterPage) each fixed the identical bug on one
# more page, because nothing counted the population. Nothing here can decide whether a
# given call site is a "primary data surface" (which rule 246 governs) or a small
# inline widget whose parent owns the error — that is a semantic judgement no grep and
# no AST selector can make, which is exactly why a zero-tolerance form of this check
# would be noise and get deleted. What it CAN do is make the population a published
# number that may not grow: a new page that ignores `error` fails the gate, and the
# only way past is to handle it or to raise the baseline in review.
#
# Coverage: single-line destructures. That is not a compromise on this tree — an
# equivalent AST sweep (esquery `ObjectPattern:has(isLoading):not(:has(error))` under
# a `use[A-Z]*()` initializer) returned the same 63 sites at #2858, because multi-line
# query destructures are not a style anyone here writes.
# NOT anchored to start-of-line: `grep -rInE` matches file CONTENT, but the self-test
# feeds the `path:line:content` shape the scan emits, and a `^` would silently never
# match there — a self-test that cannot fail is the failure mode this file already had.
QUERY_ERROR_PAT='\b(const|let)[[:space:]]+\{[^}]*\bisLoading\b[^}]*\}[[:space:]]*=[[:space:]]*use[A-Z][A-Za-z0-9_]*\('
# React's own primitives also match `use[A-Z]` — `const { options, isLoading } =
# useMemo(…)` is a derived value, not a query, and has no `error` to handle.
query_error_filter() {
  g -vE "$EXCLUDE" \
    | g -vE "=[[:space:]]*use(Memo|Callback|State|Reducer|Ref|Context|Effect)\(" \
    | g -vE "\bisError\b|\berror\b"
}
query_error_offenders() {
  g -rInE "$QUERY_ERROR_PAT" "$WEB_SRC" --include="*.tsx" 2>/dev/null | query_error_filter
}

# Rule 246, check 4f — the half of the rule QUERY_ERROR_PAT is structurally blind to
# (#3351). That pattern keys on `isLoading`, so a `data`-ONLY destructure —
#
#   const { data: ws } = useWorkspaceSettings();          // no isLoading, no error
#   …
#   if (loading || ws === undefined) return <Skeleton/>;  // never clears on a 500
#
# — is invisible to it, even though the failure mode is strictly worse: `isLoading`
# at least settles to false, whereas `ws === undefined` is true forever. #3298 fixed
# exactly this on ProjectMethodologyPage, whose sibling `data`-only line the gate
# reported nothing about while reporting the file as an offender for the line above
# it. The gate went green through five repeats of this bug class (#1764, #2656,
# #2858, #2998, #3298) partly on that blindness.
#
# Why this one is ZERO TOLERANCE where 4e is a ratchet: 4e counts every query
# destructure that ignores errors, most of which are inline widgets whose parent
# owns the failure — a judgement no scan can make, hence the ratchet. This check
# asks a much narrower and fully mechanical question: does the identifier bound by
# an error-blind query destructure appear in the CONDITION of an early return whose
# body renders `animate-pulse`? A skeleton is the page's own claim that data is
# still coming; gating one on a value that a failed fetch pins at `undefined` is a
# stall with no semantic defence. The tree holds ZERO such sites once
# ProgramCalendarPage is fixed, so there is nothing to grandfather.
#
# Scope and honest limits (do not read a 0 as more than it is):
#   * `if (…)` early returns only. A skeleton chosen by a ternary or by a child
#     component's own guard is not seen.
#   * The condition's identifiers are taken literally — `ws === undefined`,
#     `!program` and `ws` all count as "appears in the guard".
#   * Destructures that DO take `isLoading` are excluded here on purpose: 4e already
#     counts those, and double-counting would make both numbers unreadable.
#   * A `data`-only destructure whose value is read in the render body but not in a
#     guard is NOT counted — it degrades a value rather than stalling the surface
#     (BoardView, ScheduleView, SchedulePulse, ProductBacklogPage, MobileGroomingPage
#     and Sidebar are all this shape, and all correctly silent).
# The detector is POSIX awk, NOT python3 (#3351). The `lint:design-system-v2` job runs
# on `alpine:3.20` with `apk add --no-cache bash grep` and nothing else, so a python3
# implementation exits 127 there — and because `st_probe` read any non-zero exit as
# "correctly rejected", the crash made every expect-fail fixture pass vacuously while
# the gate had not run at all. awk is in busybox, so it needs no new job dependency.
# Written to POSIX/busybox awk: no gensub, no ENDFILE, no `\s`/`\b` (word boundaries
# are spelled out as `[^A-Za-z0-9_$]`), and no GNU-only grep constructs.
SKELETON_STALL_AWK='
function countch(s, c,   n, i, len) {
  n = 0; len = length(s)
  for (i = 1; i <= len; i++) if (substr(s, i, 1) == c) n++
  return n
}
# Everything after the LAST ")" on a line — for an `if (…) {` this is the ` {`, and
# for a single-statement `if (…) return <x/>;` it is the statement itself.
function after_last_paren(s,   p, last, rest) {
  last = 0
  for (;;) {
    rest = substr(s, last + 1)
    p = index(rest, ")")
    if (p == 0) break
    last = last + p
  }
  if (last == 0) return s
  return substr(s, last + 1)
}
function add_idents(s, guard,   rest, tok) {
  rest = s
  while (match(rest, /[A-Za-z_$][A-Za-z0-9_$]*/)) {
    tok = substr(rest, RSTART, RLENGTH)
    guard[tok] = 1
    rest = substr(rest, RSTART + RLENGTH)
  }
}
# `data` bindings off a use*() destructure that reads no error/isError — and no
# isLoading either, because check 4e already counts that population and double
# counting would make both numbers unreadable.
function collect_bindings(bn, bl,   i, line, m, b1, b2, body, tail, hook, w, name, cnt, seen) {
  cnt = 0
  for (i = 1; i <= nl; i++) {
    line = L[i]
    if (!match(line, /(const|let)[ \t]+\{[^}]*\}[ \t]*=[ \t]*use[A-Z][A-Za-z0-9_]*[ \t]*\(/)) continue
    m = substr(line, RSTART, RLENGTH)
    b1 = index(m, "{"); b2 = index(m, "}")
    if (b1 == 0 || b2 == 0 || b2 <= b1) continue
    body = substr(m, b1 + 1, b2 - b1 - 1)
    tail = substr(m, b2)
    if (!match(tail, /use[A-Z][A-Za-z0-9_]*/)) continue
    hook = substr(tail, RSTART, RLENGTH)
    if (hook in prim) continue
    w = " " body " "
    if (w ~ /[^A-Za-z0-9_$](isError|error|isLoading)[^A-Za-z0-9_$]/) continue
    name = ""
    if (match(w, /[^A-Za-z0-9_$]data[ \t]*:[ \t]*[A-Za-z_$][A-Za-z0-9_$]*/)) {
      name = substr(w, RSTART, RLENGTH)
      sub(/^[^A-Za-z0-9_$]data[ \t]*:[ \t]*/, "", name)
    } else if (w ~ /[^A-Za-z0-9_$]data[^A-Za-z0-9_$]/) {
      name = "data"
    }
    if (name == "" || (name in seen)) continue
    seen[name] = 1
    cnt++; bn[cnt] = name; bl[cnt] = i
  }
  return cnt
}
# Identifiers named in the condition of an `if` whose body renders a skeleton.
function collect_guards(guard,   i, j, k, d, o, bd, bo, cond, blk, seg) {
  i = 1
  while (i <= nl) {
    if (L[i] !~ /^[ \t]*if[ \t]*\(/) { i++; continue }
    d = 0; o = 0; cond = ""; j = i
    while (j <= nl) {
      d += countch(L[j], "(")
      if (index(L[j], "(") > 0) o = 1
      d -= countch(L[j], ")")
      cond = cond "\n" L[j]
      if (o && d == 0) break
      j++
    }
    if (j > nl) break
    seg = after_last_paren(L[j])
    if (index(seg, "{") == 0) {
      # Braceless `if (…) return <x/>;`. The body is the statement itself — walking
      # braces here would run to EOF and match an `animate-pulse` anywhere later in
      # the file, which is a false positive waiting to happen. A braceless guard
      # spanning more than the next line is not a shape this tree writes.
      blk = seg
      if (seg ~ /^[ \t]*$/ && j < nl) blk = seg "\n" L[j + 1]
    } else {
      bd = 0; bo = 0; blk = ""; k = j
      while (k <= nl) {
        if (k > j) seg = L[k]
        bd += countch(seg, "{")
        if (index(seg, "{") > 0) bo = 1
        bd -= countch(seg, "}")
        blk = blk "\n" L[k]
        if (bo && bd == 0) break
        k++
      }
    }
    if (index(blk, "animate-pulse") > 0) add_idents(cond, guard)
    i = j + 1
  }
}
function flush(f,   i, nbind, bn, bl, guard) {
  nbind = collect_bindings(bn, bl)
  if (nbind == 0) return
  collect_guards(guard)
  for (i = 1; i <= nbind; i++)
    if (bn[i] in guard)
      printf "%s:%d: `%s` gates a skeleton but its query reads no error\n", f, bl[i], bn[i]
}
BEGIN {
  # React own primitives also match use[A-Z]; a useMemo has no error to handle.
  split("useMemo useCallback useState useReducer useRef useContext useEffect", p, " ")
  for (i in p) prim[p[i]] = 1
  nl = 0; prevfile = ""
}
# busybox awk has no ENDFILE, so each file is flushed when the NEXT one starts.
FNR == 1 { if (nl > 0) flush(prevfile); nl = 0; delete L; prevfile = FILENAME }
{ L[++nl] = $0 }
END { if (nl > 0) flush(prevfile) }
'

skeleton_stall_offenders() {
  local files
  files="$(find "$WEB_SRC" -type f -name "*.tsx" 2>/dev/null | g -vE "$EXCLUDE" | sort)"
  # No .tsx under the root is a legitimately empty scan; awk with no file operands
  # would read stdin and hang. The expect-fail self-test fixture is what proves the
  # detector still fires, so an empty list here cannot disarm it silently.
  [ -z "$files" ] && return 0
  printf "%s\n" "$files" | tr "\n" "\0" | xargs -0 awk "$SKELETON_STALL_AWK" | drop_ignored_lines
}

# Self-test for the three pattern+filter pipelines above. Same contract as
# hex_pat_self_test: a ratchet whose pattern matches nothing reports 0 and PASSES,
# so a narrowed pattern disarms the check silently instead of failing it — which is
# literally what the 11px hole did for six sweeps. Fixtures run in BOTH directions:
# a violating line that must survive the filter, and a sanctioned line that must not.
# Input is the `path:line:content` shape the real scans produce.
pipeline_self_test() {
  local rc=0 s
  # tiny_text_filter's one carve-out (rule 118's settings tree) is anchored on
  # $WEB_SRC, so these fixture paths must be too — otherwise the whole pattern
  # self-test hard-fails the moment a scan root is injected, and its verdict would
  # be about the prefix rather than the filter.
  local web_src="$WEB_SRC"
  # -- tiny text: MUST be reported --
  # The last four are the #3475 fixtures: the retired StatusBar carve-out, a
  # fractional size outside settings, and a fractional size BELOW the settings
  # floor (which the settings carve-out must not swallow just because it starts
  # with a 9 — the floor is a value, not a leading digit).
  for s in \
    "$web_src"'/components/linkPresentation.tsx:61:  className="text-[11px] font-medium"' \
    "$web_src"'/features/assets/AssetsPage.tsx:515:  className="px-1.5 text-[11px]"' \
    "$web_src"'/features/settings/X.tsx:9:  className="text-[9px]"' \
    "$web_src"'/features/shell/StatusBar.tsx:1:  className="text-[10px]"' \
    "$web_src"'/features/foo/Bar.tsx:3:  className="text-[10px]"' \
    "$web_src"'/features/shell/StatusBar.tsx:124:  className="text-[11px]"' \
    "$web_src"'/features/me/MyWorkFocusCards.tsx:64:  className="text-[10.5px]"' \
    "$web_src"'/features/board/QueueLayout.tsx:498:  className="text-[9.5px]"' \
    "$web_src"'/features/settings/X.tsx:9:  className="text-[9.5px]"' \
    "$web_src"'/features/board/BacklogBand.tsx:84:  style={{ width: size, fontSize: size <= 18 ? 9 : 10 }}' \
    "$web_src"'/features/board/QueueLayout.tsx:289:        fontSize: 10,' \
    "$web_src"'/features/board/ReadinessChip.tsx:34:        fontSize: '"'10px'"',' \
    "$web_src"'/features/board/Foo.tsx:5:  style={{ fontSize: 11, lineHeight: 1 }}' \
    "$web_src"'/features/settings/X.tsx:9:  style={{ fontSize: 9 }}' \
    "$web_src"'/features/settings/workspace/WorkspaceMembersPage.tsx:74:  style={{ fontSize: size * 0.42 }}'; do
    grep -q . <<<"$(printf '%s\n' "$s" | g -E "$TINY_TEXT_PAT" | tiny_text_filter)" \
      || { echo "::error:: tiny-text pipeline MISSED an offender: $s" >&2; rc=1; }
  done
  # -- tiny text: MUST NOT be reported --
  for s in \
    "$web_src"'/features/settings/X.tsx:9:  className="text-[11px]"' \
    "$web_src"'/features/settings/X.tsx:9:  className="text-[10px]"' \
    "$web_src"'/features/settings/X.tsx:9:  className="text-[10.5px]"' \
    "$web_src"'/features/schedule/BulkEditSheet.tsx:446:        {/* text-xs, not text-[11px]: rationale */}' \
    "$web_src"'/features/foo/Bar.spec.ts:3:  expect(x).toContain("text-[11px]")' \
    "$web_src"'/features/foo/Bar.tsx:3:  className="text-[12.5px]"' \
    "$web_src"'/features/foo/Bar.tsx:3:  className="text-[12px]"' \
    "$web_src"'/features/settings/X.tsx:9:  style={{ fontSize: 10 }}' \
    "$web_src"'/features/settings/X.tsx:9:  style={{ fontSize: '"'11px'"' }}' \
    "$web_src"'/features/board/Foo.tsx:5:  style={{ fontSize: 12, lineHeight: 1 }}' \
    "$web_src"'/features/board/Foo.tsx:5:  style={{ fontSize: 14 }}' \
    "$web_src"'/features/board/FlowCharts.tsx:38:  fontSize: 11, // tiny-text-ok: SVG chart axis tick'; do
    grep -q . <<<"$(printf '%s\n' "$s" | g -E "$TINY_TEXT_PAT" | tiny_text_filter)" \
      && { echo "::error:: tiny-text pipeline COUNTED a sanctioned line: $s" >&2; rc=1; }
  done
  # -- semantic tint: MUST be reported (bare, resting fills) --
  for s in \
    'packages/web/src/a/M.tsx:135:  className="border-semantic-warning/40 bg-semantic-warning/10 px-3"' \
    'packages/web/src/a/T.tsx:17:  Yours: "bg-semantic-success/10 text-semantic-success"' \
    'packages/web/src/a/C.tsx:37:  <span className="block h-full bg-semantic-critical/60" />' \
    'packages/web/src/a/R.tsx:35:  className="rounded-full bg-semantic-on-track/15"'; do
    grep -q . <<<"$(printf '%s\n' "$s" | g -E "$SEM_TINT_PAT" | sem_tint_filter)" \
      || { echo "::error:: semantic-tint pipeline MISSED an offender: $s" >&2; rc=1; }
  done
  # -- semantic tint: MUST NOT be reported --
  for s in \
    'packages/web/src/a/P.tsx:233:  className="text-semantic-critical hover:bg-semantic-critical/5"' \
    'packages/web/src/a/D.tsx:115:  className="bg-semantic-critical hover:bg-semantic-critical/90"' \
    'packages/web/src/a/R.tsx:61:  ? "bg-semantic-at-risk-bg hover:bg-semantic-at-risk/10"' \
    'packages/web/src/a/A.tsx:9:  className="focus-visible:bg-semantic-critical/5"' \
    'packages/web/src/a/B.tsx:9:  className="bg-semantic-at-risk-bg text-semantic-at-risk"' \
    'packages/web/src/a/B.test.tsx:9:  expect(c).toContain("bg-semantic-warning/10")'; do
    grep -q . <<<"$(printf '%s\n' "$s" | g -E "$SEM_TINT_PAT" | sem_tint_filter)" \
      && { echo "::error:: semantic-tint pipeline COUNTED a legitimate line: $s" >&2; rc=1; }
  done
  # -- unhandled query error: MUST be reported --
  for s in \
    'packages/web/src/features/roster/RosterPage.tsx:21:  const { data: roster = [], isLoading } = useProjectResourcePool(projectId);' \
    'packages/web/src/a/X.tsx:4:  const { data, isLoading } = useThing(id);'; do
    grep -q . <<<"$(printf '%s\n' "$s" | g -E "$QUERY_ERROR_PAT" | query_error_filter)" \
      || { echo "::error:: query-error pipeline MISSED an offender: $s" >&2; rc=1; }
  done
  # -- unhandled query error: MUST NOT be reported --
  for s in \
    'packages/web/src/a/X.tsx:4:  const { data, isLoading, isError, refetch } = useThing(id);' \
    'packages/web/src/a/X.tsx:4:  const { data, isLoading, error } = useThing(id);' \
    'packages/web/src/a/X.tsx:4:  const { open, setOpen } = useDisclosure();' \
    'packages/web/src/a/X.tsx:61:  const { options, isLoading } = useMemo(() => build(), []);' \
    'packages/web/src/a/X.test.tsx:4:  const { data, isLoading } = useThing(id);'; do
    grep -q . <<<"$(printf '%s\n' "$s" | g -E "$QUERY_ERROR_PAT" | query_error_filter)" \
      && { echo "::error:: query-error pipeline COUNTED a handled/irrelevant line: $s" >&2; rc=1; }
  done
  return $rc
}
if ! pipeline_self_test; then
  echo "design-system-v2: a check pipeline is broken — refusing to report counts it cannot be trusted to produce." >&2
  exit 1
fi

# A Suspense fallback that is a DOM element wrapping immediate text — i.e. a bare
# "Loading…" line where rule 248 requires a shape-mirroring skeleton.
bare_suspense_fallback_offenders() {
  g -rInE "fallback=\{<(div|span|p|section)[^>]*>[[:space:]]*[A-Za-z]" \
    "$WEB_SRC" --include="*.tsx" 2>/dev/null | g -vE "$EXCLUDE"
}

# Lines in the shell that apply a raw dark navy SURFACE not gated by `dark:`.
# (bg-black scrims are intentionally NOT matched — only navy chrome surfaces.)
dark_chrome_offenders() {
  grep -rInE "bg-(navy-[789]00|gantt-surface)\b|bg-\[#(0[eE]1626|15223[cC]|1[bB]2[aA]4[aA])\]" \
    "$SHELL_SRC" --include="*.tsx" 2>/dev/null \
    | grep -vE "$EXCLUDE" \
    | grep -vE "dark:bg-(navy-[789]00|gantt-surface)|dark:bg-\[#" || true
}

# `role="switch"` outside the shared Toggle (#4621). Prose naming the attribute is
# skipped via the same comment-line filter the tiny-text scan uses.
raw_switch_offenders() {
  g -rInE 'role="switch"' "$WEB_SRC" --include="*.tsx" 2>/dev/null \
    | g -vE "$EXCLUDE" \
    | g -vE "^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*|\{/\*)" \
    | g -vE "^$WEB_SRC/features/settings/components/Toggle\.tsx:" || true
}

# A literal ⚠ in rendered source (#3864, rule 242): a glyph standing in for a UI icon
# must be the house WarningIcon SVG, which inherits currentColor and is aria-hidden.
# ZERO TOLERANCE. Scoped to ⚠ ONLY: ✓ ✗ ⚡ still have ~27 legitimate/unswept uses in
# non-test .tsx today, so adding them would red main — widen the glyph set below once
# they are swept. Comment lines are skipped (prose naming the glyph is documentation).
status_glyph_offenders() {
  g -rInE '⚠' "$WEB_SRC" --include="*.tsx" 2>/dev/null \
    | g -vE "$EXCLUDE" \
    | g -vE "^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*|\{/\*)" || true
}

fail=0
hex=$(hex_count)
arb=$(arbitrary_count)
shadow=$(shadow_count)
black=$(black_rgba_count)
style_color=$(style_color_offenders | wc -l | tr -d ' ')
dark_chrome=$(dark_chrome_offenders | wc -l | tr -d ' ')
tiny_text=$(tiny_text_offenders | wc -l | tr -d ' ')
bare_suspense=$(bare_suspense_fallback_offenders | wc -l | tr -d ' ')
sem_tint=$(sem_tint_offenders | wc -l | tr -d ' ')
query_error=$(query_error_offenders | wc -l | tr -d ' ')
skeleton_stall=$(skeleton_stall_offenders | wc -l | tr -d ' ')
raw_switch=$(raw_switch_offenders | wc -l | tr -d ' ')
status_glyph=$(status_glyph_offenders | wc -l | tr -d ' ')

echo "design-system-v2: hex=$hex (≤$BASELINE_HEX) · arbitrary-color=$arb (≤$BASELINE_ARBITRARY) · shadow=$shadow (≤$BASELINE_SHADOW) · black-rgba=$black (≤$BASELINE_BLACK) · style-color=$style_color (≤$BASELINE_STYLE_COLOR) · dark-chrome=$dark_chrome (=0) · tiny-text=$tiny_text (≤$BASELINE_TINY_TEXT) · bare-suspense=$bare_suspense (=0) · semantic-tint=$sem_tint (=0) · query-error-unhandled=$query_error (≤$BASELINE_QUERY_ERROR) · skeleton-stall=$skeleton_stall (=0) · raw-switch=$raw_switch (≤$BASELINE_RAW_SWITCH) · status-glyph=$status_glyph (=0)" >&2

if (( arb > BASELINE_ARBITRARY )); then
  {
    echo "::error:: $arb arbitrary Tailwind color value classes (baseline $BASELINE_ARBITRARY)."
    echo "  Use a Design System token, not bg-[#...]/text-[#...]. New offenders:"
    grep -rInE "(bg|text|border|ring|fill|stroke|from|to|via|divide|outline|decoration|shadow)-\[#" \
      "$WEB_SRC" --include="*.tsx" --include="*.ts" 2>/dev/null | grep -vE "$EXCLUDE" | sed "$SED_INDENT4"
  } >&2
  fail=1
elif (( arb < BASELINE_ARBITRARY )); then
  echo "::notice:: arbitrary color classes dropped to $arb — lower BASELINE_ARBITRARY in $(basename "$0") to $arb."
fi

if (( hex > BASELINE_HEX )); then
  {
    echo "::error:: $hex raw hex literals in component source (baseline $BASELINE_HEX) — you added new hardcoded colors."
    echo "  Define colors as tokens in globals.css / tailwind.config.ts (ADR-0126, rule 8); consume the token."
  } >&2
  fail=1
elif (( hex < BASELINE_HEX )); then
  echo "::notice:: hex literals dropped to $hex — lower BASELINE_HEX in $(basename "$0") to $hex to lock the gain."
fi

if (( shadow > BASELINE_SHADOW )); then
  {
    echo "::error:: $shadow off-token box-shadows (baseline $BASELINE_SHADOW) — v2 is borders-over-shadows (rule 1)."
    echo "  Use 'border border-neutral-border' to separate; reserve shadow-card/shadow-pop for popover/drawer/modal/palette/toast. Offenders:"
    grep -rInE "\bshadow-(sm|md|lg|xl|2xl|inner)\b|shadow-\[" \
      "$WEB_SRC" --include="*.tsx" --include="*.ts" 2>/dev/null | grep -vE "$EXCLUDE" | sed "$SED_INDENT4"
  } >&2
  fail=1
elif (( shadow < BASELINE_SHADOW )); then
  echo "::notice:: off-token shadows dropped to $shadow — lower BASELINE_SHADOW in $(basename "$0") to $shadow."
fi

if (( black > BASELINE_BLACK )); then
  {
    echo "::error:: $black inline rgba(0,0,0,α) color values (baseline $BASELINE_BLACK) — the black-on-blue antipattern (issue 1638)."
    echo "  A fixed black value renders invisible on the dark navy surfaces. Use a mode-aware token (var(--color-*) / a COLOR_DARK palette entry). Offenders:"
    grep -rInE "rgba\(0, ?0, ?0, ?[0-9]?\.[0-9]" \
      "$WEB_SRC" --include="*.tsx" --include="*.ts" 2>/dev/null | grep -vE "$EXCLUDE" | sed "$SED_INDENT4"
  } >&2
  fail=1
elif (( black < BASELINE_BLACK )); then
  echo "::notice:: black-rgba values dropped to $black — lower BASELINE_BLACK in $(basename "$0") to $black to lock the gain."
fi

if (( style_color > BASELINE_STYLE_COLOR )); then
  {
    echo "::error:: $style_color constant color literal(s) in an inline style/color property (baseline $BASELINE_STYLE_COLOR, rule 8, #4395)."
    echo "  Use a token class (text-white, text-neutral-*, bg-brand-*) or var(--color-*); a dynamic value (background: m.accent) is fine, a constant hex/rgb() is not. Offenders:"
    style_color_offenders | sed "$SED_INDENT4"
  } >&2
  fail=1
elif (( style_color < BASELINE_STYLE_COLOR )); then
  echo "::notice:: inline style color literals dropped to $style_color — lower BASELINE_STYLE_COLOR in $(basename "$0") to $style_color."
fi

if (( dark_chrome > 0 )); then
  {
    echo "::error:: $dark_chrome dark-chrome-on-light occurrence(s) in $SHELL_SRC (ADR-0126 §4 — never a dark sidebar on a light app)."
    echo "  Shell chrome must use the adaptive 'bg-chrome-surface' token (it swaps with the .dark class), not a raw dark navy fill. Offenders:"
    dark_chrome_offenders | sed "$SED_INDENT4"
  } >&2
  fail=1
fi

if (( tiny_text > BASELINE_TINY_TEXT )); then
  {
    echo "::error:: $tiny_text sub-floor type occurrence(s) (baseline $BASELINE_TINY_TEXT) — the type floor is text-xs (12px, rule 50)."
    echo "  text-[10px] is permitted only inside features/settings (rule 118); text-[9px] and below are prohibited everywhere. Offenders:"
    tiny_text_offenders | sed "$SED_INDENT4"
  } >&2
  fail=1
elif (( tiny_text < BASELINE_TINY_TEXT )); then
  echo "::notice:: sub-floor type dropped to $tiny_text — lower BASELINE_TINY_TEXT in $(basename "$0") to $tiny_text to lock the gain."
fi

if (( bare_suspense > 0 )); then
  {
    echo "::error:: $bare_suspense bare text node(s) used as a Suspense fallback (rule 248)."
    echo "  Render a skeleton that mirrors the surface's shape so the layout does not jump when the chunk lands. Offenders:"
    bare_suspense_fallback_offenders | sed "$SED_INDENT4"
  } >&2
  fail=1
fi

if (( sem_tint > 0 )); then
  {
    echo "::error:: $sem_tint resting bg-semantic-{state}/N tint(s) (rule 8b) — use the pre-computed -bg token."
    echo "  bg-semantic-warning/10 is NOT bg-semantic-warning-bg: the base token is the AA-safe TEXT color and the -bg token is the brand fill, a different hue in both modes (globals.css). Swap to bg-semantic-{state}-bg, or bg-semantic-{state} at full strength for a solid indicator. Interaction-state washes (hover:/focus:/…) are exempt. Offenders:"
    sem_tint_offenders | sed "$SED_INDENT4"
  } >&2
  fail=1
fi

if (( query_error > BASELINE_QUERY_ERROR )); then
  {
    echo "::error:: $query_error query destructure(s) taking isLoading but never error/isError (baseline $BASELINE_QUERY_ERROR, rule 246)."
    echo "  A failed fetch then renders as an empty or perpetually-skeletal surface — indistinguishable from 'nothing here yet' (#1764/#1937/#1942/#2858). Destructure error/isError and render <QueryErrorState/>. Offenders:"
    query_error_offenders | sed "$SED_INDENT4"
  } >&2
  fail=1
elif (( query_error < BASELINE_QUERY_ERROR )); then
  echo "::notice:: unhandled query errors dropped to $query_error — lower BASELINE_QUERY_ERROR in $(basename "$0") to $query_error to lock the gain."
fi

if (( raw_switch > BASELINE_RAW_SWITCH )); then
  {
    echo "::error:: $raw_switch hand-rolled role=\"switch\" control(s) (baseline $BASELINE_RAW_SWITCH, #4621)."
    echo "  Use the shared Toggle (features/settings/components/Toggle.tsx): one knob size, one focus ring, one disabled/busy treatment. Offenders:"
    raw_switch_offenders | sed "$SED_INDENT4"
  } >&2
  fail=1
elif (( raw_switch < BASELINE_RAW_SWITCH )); then
  echo "::notice:: raw role=switch controls dropped to $raw_switch — lower BASELINE_RAW_SWITCH in $(basename "$0") to $raw_switch."
fi

if (( skeleton_stall > 0 )); then
  {
    echo "::error:: $skeleton_stall query value(s) gating a loading skeleton whose query reads no error/isError (rule 246, #3351)."
    echo "  A failed fetch pins the value at undefined, so the guard NEVER clears and the surface pulses forever — no error, no retry. Destructure isError + refetch and render <QueryErrorState/> ABOVE the skeleton guard (see ProgramCalendarPage / ProjectMethodologyPage). Offenders:"
    skeleton_stall_offenders | sed "$SED_INDENT4"
  } >&2
  fail=1
fi

if (( status_glyph > 0 )); then
  {
    echo "::error:: $status_glyph literal ⚠ glyph(s) in rendered source (rule 242, #3864)."
    echo "  Use <WarningIcon aria-hidden=\"true\" className=\"inline-block h-3 w-3 align-[-0.125em]\" /> from components/Icons.tsx; it inherits currentColor and is not read aloud as \"warning sign\". Offenders:"
    status_glyph_offenders | sed "$SED_INDENT4"
  } >&2
  fail=1
fi

if (( fail )); then
  echo "design-system-v2 gate FAILED — see ADR-0126 (rules), and the brand skill and ADR-1298 (current design system; docs/design/v2-golden-standard.md covers the v1 shell only)." >&2
  exit 1
fi
echo "design-system-v2 gate passed."
