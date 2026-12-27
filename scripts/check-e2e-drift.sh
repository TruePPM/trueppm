#!/usr/bin/env bash
# Static half of the .claude/rules/e2e.md "grep packages/web/e2e/ before you commit a UI
# change" recipe (#1450). `make pre-push` does not run Playwright, so a spec
# asserting on a label this branch removed or reworded only fails in CI.
#
# For what this branch REMOVED from packages/web/src (non-test files) and did not
# re-add in the same diff, search packages/web/e2e/ and WARN where a spec still
# relies on it:
#   - string literals and JSX text of 6+ characters, matched verbatim;
#   - the same text inside an e2e regex locator (`name: /text/i`), honoring the
#     `i` flag;
#   - short or lowercase `aria-label` values, matched as an accessible name
#     (`name:`, `getByLabel(`, `[aria-label=`);
#   - literal `role="..."` values, matched as `getByRole(` or `[role=` (roles
#     that native elements also carry, such as button or link, are skipped);
#   - keybinds (`e.key ===`, `case` on a key, `key:`, `useHotkeys(`,
#     `aria-keyshortcuts=`), matched inside a `press(` call.
#
# Warning-level on purpose: copy legitimately lives in both trees. It never fails
# the push, and a clean run is NOT proof the specs still pass. It does not see:
# names or keys built from variables, templates or ternaries; a regex locator
# that matches only part of the removed text (`/remove/i` for "Remove item");
# JSX text alone on its own line (the usual prettier layout); text under 6
# characters (`<b>Save</b>`); a removed short `aria-label="Undo"` when the spec
# matches it by regex (`{ name: /undo/i }`); added items or section counts; and the generic navigation keys (Enter, Escape,
# Tab, Space, arrows, Home, End, PageUp/Down, Backspace, Delete), which are
# skipped as too noisy. Keep using the manual grep recipe in .claude/rules/e2e.md
# for those. Only e2e `*.ts` files are searched (no `.tsx` specs exist).
#
# Runs on macOS (bash 3.2, BSD awk) and BusyBox: no GNU-only flags.
#
# Usage: check-e2e-drift.sh [--self-test]
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${root}"

# Read a unified diff on stdin; print "<kind>\t<value>" for every candidate that
# appears on a removed line and on no added line. Kinds: lit, label, role, key.
removed_tokens() {
  awk '
    # The text between the first quote in m and the quote that ends m.
    function quoted(m,   q) {
      q = substr(m, length(m), 1)
      m = substr(m, 1, length(m) - 1)
      return substr(m, index(m, q) + 1)
    }
    # Run re over line and store each quoted value under kind.
    function scan(line, re, kind, store,   s, v) {
      s = line
      while (match(s, re)) {
        v = substr(s, RSTART, RLENGTH)
        sub(/[ \t]*:$/, "", v)   # the case-label pattern ends at its colon
        v = quoted(v)
        s = substr(s, RSTART + RLENGTH)
        if (v == "") continue
        # Long labels are already covered verbatim by the lit kind.
        if (kind == "label" && length(v) >= 6 && v !~ /^[a-z0-9_.-]+$/) continue
        if (kind == "key" && v ~ /^(Enter|Escape|Esc|Tab| |Space|Spacebar|Home|End|PageUp|PageDown|Backspace|Delete|Arrow(Up|Down|Left|Right))$/) continue
        # Native elements carry these roles too, so dropping the attribute
        # rarely breaks a locator and every one of them is queried everywhere.
        if (kind == "role" && v ~ /^(button|link|textbox|heading|list|listitem|checkbox|radio|img|table|row|cell)$/) continue
        store[kind "\t" v] = 1
      }
    }
    function grab(line, store,   s, m) {
      s = line
      while (match(s, /"[^"\\]{6,}"|\047[^\047\\]{6,}\047|>[^<>{}]{6,}</)) {
        m = substr(s, RSTART + 1, RLENGTH - 2)
        sub(/^[ \t]+/, "", m); sub(/[ \t]+$/, "", m)
        if (m !~ /^(Escape|PageDown|Backspace|Spacebar|Arrow(Up|Down|Left|Right))$/ && m ~ /[A-Za-z]/ && length(m) >= 6 &&m !~ /^(\.|\/|@|#|[a-z]+:)/ && m !~ /^[a-z0-9_.-]+$/) store["lit\t" m] = 1
        s = substr(s, RSTART + RLENGTH)
      }
      scan(line, "aria-label=[{]?(\"[^\"]*\"|\047[^\047]*\047)", "label", store)
      scan(line, "(^|[^-A-Za-z_])role=[{]?(\"[a-z]+\"|\047[a-z]+\047)", "role", store)
      scan(line, "([.]key|[.]code)[ \t]*[!=]==?[ \t]*(\"[^\"]+\"|\047[^\047]+\047)", "key", store)
      scan(line, "(^|[^A-Za-z_])(key|shortcut|hotkey):[ \t]*(\"([^\"]|[A-Za-z]+[+][^\"]+)\"|\047([^\047]|[A-Za-z]+[+][^\047]+)\047)", "key", store)
      scan(line, "case[ \t]+(\"([^\"]|Key[A-Z]|F[0-9]+)\"|\047([^\047]|Key[A-Z]|F[0-9]+)\047)[ \t]*:", "key", store)
      scan(line, "(useHotkeys[(]|aria-keyshortcuts=[{]?)[ \t]*(\"[^\"]+\"|\047[^\047]+\047)", "key", store)
    }
    /^\+\+\+|^---/ { next }
    /^-/ { grab(substr($0, 2), rem) }
    /^\+/ { grab(substr($0, 2), add) }
    END { for (t in rem) if (!(t in add)) print t }
  '
}

# Escape a value for use inside an extended regular expression.
ere_escape() {
  printf '%s' "$1" | sed 's/[][\.*^$+?(){}|]/\\&/g'
}

# e2e_grep <corpus> <grep args...>: first three matching "file:line:text" lines.
# The corpus is every e2e `*.ts` line, built once: one process per token, and
# no --include, which BusyBox grep lacks.
e2e_grep() {
  local corpus="$1"
  shift
  grep "$@" "${corpus}" 2>/dev/null | sed -n 1,3p || true
}

# regex_hits <dir> <file of literals>: print "<literal>\t<file:line:text>" where a
# regex literal in a spec contains the removed text. A line that also holds the
# text verbatim is left to the verbatim search.
regex_hits() {
  local dir="$1" lits="$2"
  find "${dir}" -type f -name '*.ts' -exec awk -v lits="${lits}" '
    BEGIN { while ((getline l < lits) > 0) want[l] = 1 }
    {
      s = $0
      while (match(s, /[(:=,|[][ \t]*\/([^\/\\*]|\\.)([^\/\\]|\\.)*\/[dgimsuy]*/)) {
        m = substr(s, RSTART, RLENGTH)
        s = substr(s, RSTART + RLENGTH)
        m = substr(m, index(m, "/") + 1)
        flags = m; sub(/^.*\//, "", flags)
        sub(/\/[a-z]*$/, "", m)
        gsub(/\\/, "", m)
        for (l in want) {
          if (index($0, l)) continue
          if (flags ~ /i/ ? index(tolower(m), tolower(l)) : index(m, l))
            printf "%s\t%s:%d:%s\n", l, FILENAME, FNR, $0
        }
      }
    }
  ' {} + 2>/dev/null || true
}

# Read "<kind>\t<value>" lines on stdin, search $1 (an e2e dir), print warnings
# to stderr. Returns 0 always.
warn_for_tokens() {
  local e2e_dir="$1" found=0 kind value hits esc mods name lits corpus q="[\"'\`]"
  lits="$(mktemp)"
  corpus="$(mktemp)"
  find "${e2e_dir}" -type f -name '*.ts' -exec grep -n '' /dev/null {} + >"${corpus}" 2>/dev/null || true
  report() {
    if [ "${found}" -eq 0 ]; then
      echo "WARNING e2e drift: removed from packages/web/src but still used in packages/web/e2e/ (warning only):" >&2
    fi
    found=1
    echo "  $1" >&2
    printf '%s\n' "$2" | sed 's/^/    /' >&2
  }
  while IFS=$'\t' read -r kind value; do
    [ -n "${value}" ] || continue
    esc="$(ere_escape "${value}")"
    case "${kind}" in
      lit)
        printf '%s\n' "${value}" >>"${lits}"
        hits="$(e2e_grep "${corpus}" -F -e "${value}")"
        name="\"${value}\""
        ;;
      label)
        hits="$(e2e_grep "${corpus}" -E -e "(name:[ ]*|getByLabel[(]|aria-label[*^\$]?=)${q}${esc}${q}")"
        name="aria-label \"${value}\""
        ;;
      role)
        hits="$(e2e_grep "${corpus}" -E -e "(getByRole[(]|\\[role=)${q}${esc}${q}")"
        name="role \"${value}\""
        ;;
      key)
        # Modifiers are allowed before the key: 'k' matches press('Meta+k').
        # A source chord ('mod+k') matches any modified press of its last key,
        # because Playwright spells the modifiers differently.
        mods='*'
        if [[ "${value}" == ?*+?* ]]; then
          esc="$(ere_escape "${value##*+}")"
          mods='+'
        fi
        hits="$(e2e_grep "${corpus}" -i -E -e "press(Sequentially)?[(](.*,[ ]*)?${q}([A-Za-z]+[+])${mods}${esc}${q}")"
        name="key \"${value}\""
        ;;
      *) continue ;;
    esac
    [ -z "${hits}" ] || report "${name}" "${hits}"
  done
  if [ -s "${lits}" ]; then
    hits="$(regex_hits "${e2e_dir}" "${lits}" | sed -n 1,10p)"
    [ -z "${hits}" ] || report "regex locators containing removed text:" "${hits}"
  fi
  rm -f "${lits}" "${corpus}"
  if [ "${found}" -eq 1 ]; then
    echo "  Update those specs in the same commit and run them: cd packages/web && npx playwright test e2e/<spec>.spec.ts" >&2
  fi
  return 0
}

self_test() {
  local tmp out
  tmp="$(mktemp -d)"
  # shellcheck disable=SC2064  # expand now: tmp is local to this function
  trap "rm -rf '${tmp}'" EXIT
  cat >"${tmp}/a.spec.ts" <<'SPEC'
await page.getByText('Remove item').click();
await page.getByRole('button', { name: /delete forever/i }).click();
await page.getByRole('button', { name: /Save \(draft\)/ }).click();
await page.getByRole('button', { name: 'Undo' }).click();
await page.getByRole('menuitemcheckbox').click();
await page.keyboard.press('ControlOrMeta+k');
await page.locator('body').press("?");
await page.keyboard.press('Escape');
await page.getByText('Save').click();
await page.getByRole('button', { name: /zoom/i }).click();
SPEC

  # expect_warn <name> <needle> <diff lines...>
  expect_warn() {
    local label="$1" needle="$2"
    shift 2
    out="$(printf '%s\n' '--- a/x.tsx' '+++ b/x.tsx' "$@" | removed_tokens | sort | warn_for_tokens "${tmp}" 2>&1)"
    case "${out}" in
      *"${needle}"*) ;;
      *) echo "self-test ${label}: expected '${needle}', got '${out}'" >&2; exit 1 ;;
    esac
  }
  expect_quiet() {
    local label="$1"
    shift
    out="$(printf '%s\n' '--- a/x.tsx' '+++ b/x.tsx' "$@" | removed_tokens | sort | warn_for_tokens "${tmp}" 2>&1)"
    [ -z "${out}" ] || { echo "self-test ${label}: expected silence, got '${out}'" >&2; exit 1; }
  }

  expect_warn literal '"Remove item"' '-<b>Remove item</b>' '+<b>Archive item</b>'
  expect_warn regex-ignorecase 'a.spec.ts:2:' '-<b>Delete forever</b>'
  expect_warn regex-escaped 'a.spec.ts:3:' '-const t = "Save (draft)";'
  expect_warn label 'aria-label "Undo"' '-<button aria-label="Undo" />' '+<button aria-label="Redo" />'
  expect_warn role 'role "menuitemcheckbox"' '-<li role="menuitemcheckbox">' '+<li role="menuitem">'
  expect_warn key-handler 'key "k"' "-  if (e.metaKey && e.key === 'k') open();"
  expect_warn key-table 'key "?"' "-  { key: '?', run: openHelp },"
  expect_warn key-case 'key "?"' "-    case '?':"
  expect_warn key-hotkeys 'key "mod+k"' "-  useHotkeys('mod+k', open);"
  expect_quiet generic-key "-  if (e.key === 'Escape') close();"
  expect_quiet readded-literal '-<b>Remove item</b>' '+<i>Remove item</i>'
  expect_quiet readded-key "-  if (e.key === '?') a();" "+  else if (e.key === '?') b();"
  expect_quiet readded-role '-<li role="menuitemcheckbox">' '+<div role="menuitemcheckbox">'
  expect_quiet native-role '-<div role="button">'
  expect_quiet unused '-<b>Never used text</b>' '-<b aria-label="Nope" role="grid" />'
  # Documented limits (header above): no warning although a spec relies on it.
  expect_quiet limit-own-line-jsx '-  Remove item' '+  Archive item'
  expect_quiet limit-short-text '-<b>Save</b>' '+<b>Keep</b>'
  expect_quiet limit-short-label-regex '-<button aria-label="Zoom" />'
  expect_quiet data-role "-  const u = { role: 'admin' };" '-  <X data-role="menuitemcheckbox" />'
  echo "check-e2e-drift self-test OK"
}

if [ "${1:-}" = "--self-test" ]; then
  self_test
  exit 0
fi

[ -d packages/web/e2e ] || exit 0
base="${TRUEPPM_E2E_DRIFT_BASE:-$(git merge-base origin/main HEAD 2>/dev/null || true)}"
if [ -z "${base}" ]; then
  echo "check-e2e-drift: origin/main unavailable; skipping" >&2
  exit 0
fi

diff_text="$(git diff -U0 "${base}" -- 'packages/web/src' \
  ':(exclude)*.test.ts' ':(exclude)*.test.tsx' ':(exclude)packages/web/src/test' 2>/dev/null || true)"
[ -n "${diff_text}" ] || exit 0

printf '%s\n' "${diff_text}" | removed_tokens | sort | warn_for_tokens packages/web/e2e
exit 0
