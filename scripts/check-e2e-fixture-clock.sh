#!/usr/bin/env bash
# A Playwright spec with absolute Oct/Nov 2026 fixture dates must pin the clock (#5120).
#
# The schedule view's one-shot initial framing reads the wall clock
# (`computeInitialFraming`, `MIN_FRAMED_BAR_COVERAGE`). Fixture dates are absolute,
# so once today drifts past the bars, framing falls back to fit-to-project and
# pxPerDay changes: zoom, scrollLeft and pixel-position assertions fail on a date,
# not on a code change (#5119 fixed schedule.spec.ts after it did exactly that).
#
# A spec containing a `2026-10-DD` / `2026-11-DD` literal must therefore call
# `pinFixtureClock(page)` (fixtures/fixture-clock.ts) or use `page.clock` itself,
# or be listed in packages/web/e2e/fixture-clock-baseline.txt. The baseline is a
# ratchet, not a review: its entries were measured (#5120) by running them with the
# browser clock moved to 2027-08-01 (`page.clock.install`), and none depended on
# initial framing. It can only shrink: an entry whose spec is now pinned, no longer
# has the literal, or no longer exists fails, so delete it.
#
# Usage: scripts/check-e2e-fixture-clock.sh [SPEC_DIR [BASELINE]]
#        scripts/check-e2e-fixture-clock.sh --self-test
#
# Exit: 0 clean, 1 violation, 2 invocation error.
set -euo pipefail

SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if [ "${1:-}" = "--self-test" ]; then
  st_tmp="$(mktemp -d)"
  # shellcheck disable=SC2064
  trap "rm -rf '$st_tmp'" EXIT
  st_rc=0
  mk() { mkdir -p "$st_tmp/$1"; : >"$st_tmp/$1/base.txt"; }
  probe() { # <name> <expect-pass|expect-fail> <dir>
    if bash "$SELF" "$st_tmp/$3" "$st_tmp/$3/base.txt" >/dev/null 2>&1; then got=pass; else got=fail; fi
    if [ "$got" = "${2#expect-}" ]; then echo "SELF-TEST OK: $1"; else echo "SELF-TEST FAILED: $1 ($got)" >&2; st_rc=1; fi
  }
  mk ok-pinned;  echo "await pinFixtureClock(page); const d = '2026-10-15';" >"$st_tmp/ok-pinned/a.spec.ts"
  mk ok-clock;   echo "await page.clock.setFixedTime(1); const d = '2026-11-02';" >"$st_tmp/ok-clock/a.spec.ts"
  mk ok-nodate;  echo "const d = '2027-01-01';" >"$st_tmp/ok-nodate/a.spec.ts"
  mk bad-unpinned; echo "const d = '2026-10-15';" >"$st_tmp/bad-unpinned/a.spec.ts"
  mk ok-waived;  echo "const d = '2026-10-15';" >"$st_tmp/ok-waived/a.spec.ts"; echo a.spec.ts >"$st_tmp/ok-waived/base.txt"
  mk bad-stale-pinned; echo "pinFixtureClock(page); '2026-10-15'" >"$st_tmp/bad-stale-pinned/a.spec.ts"; echo a.spec.ts >"$st_tmp/bad-stale-pinned/base.txt"
  mk bad-stale-missing; echo b.spec.ts >"$st_tmp/bad-stale-missing/base.txt"
  probe "pinFixtureClock spec" expect-pass ok-pinned
  probe "page.clock spec" expect-pass ok-clock
  probe "spec without a Oct/Nov 2026 literal" expect-pass ok-nodate
  probe "unpinned spec with a literal" expect-fail bad-unpinned
  probe "waived spec" expect-pass ok-waived
  probe "stale waiver (now pinned)" expect-fail bad-stale-pinned
  probe "stale waiver (spec gone)" expect-fail bad-stale-missing
  exit "$st_rc"
fi

DIR="${1:-$ROOT/packages/web/e2e}"
BASE="${2:-$ROOT/packages/web/e2e/fixture-clock-baseline.txt}"
[ -d "$DIR" ] || { echo "no such spec dir: $DIR" >&2; exit 2; }
[ -f "$BASE" ] || { echo "no such baseline: $BASE" >&2; exit 2; }

rc=0
has_literal() { grep -qE "2026-1[01]-[0-9]{2}" "$1"; }
is_pinned() { grep -qE "pinFixtureClock|page\.clock|\.clock\.(install|setFixedTime|setSystemTime)" "$1"; }
waived() { grep -qxF "$1" <(grep -v '^#' "$BASE" | sed '/^$/d'); }

for f in "$DIR"/*.spec.ts; do
  [ -e "$f" ] || continue
  n="$(basename "$f")"
  has_literal "$f" || continue
  is_pinned "$f" && continue
  waived "$n" && continue
  echo "FAIL $n: absolute 2026-10/11 fixture dates with no pinned clock. Call pinFixtureClock(page) from ./fixtures/fixture-clock before the first navigation (#5120)." >&2
  rc=1
done

while IFS= read -r n; do
  case "$n" in ''|'#'*) continue ;; esac
  f="$DIR/$n"
  if [ ! -f "$f" ]; then echo "FAIL baseline entry $n: spec no longer exists; delete the entry." >&2; rc=1
  elif ! has_literal "$f"; then echo "FAIL baseline entry $n: no longer has a 2026-10/11 literal; delete the entry." >&2; rc=1
  elif is_pinned "$f"; then echo "FAIL baseline entry $n: now pins its clock; delete the entry." >&2; rc=1
  fi
done <"$BASE"

[ "$rc" -eq 0 ] && echo "e2e fixture clock: OK"
exit "$rc"
