# ADR-1655: Defer i18n and l10n to post-1.0, and keep the code cheap to localize

## Status

Accepted (2026-12-27, #728). Proposed 2026-12-20.

**Note (2026-12-27, maintainer decision):** renamable record-type nouns (a workspace
overriding the words for project, task, resource, baseline or program), which the
roadmap had folded into this decision's scope, are deferred together with i18n, to
after 1.0. Vocabulary that already ships, such as the configurable iteration label
(ADR-0111) and the per-methodology wording, is unaffected and stays.

## Context

TruePPM ships in English only. No message-extraction library is installed in the
web app (`packages/web/package.json` carries no i18next, react-intl or formatjs) or
the API (no gettext catalogs), and the API's `LANGUAGE_CODE` is `en-us`. The product
is self-hosted and sold into a global market, so the absence of translation is a
decision someone should have recorded rather than a silent gap (#728). The roadmap
moved the decision to 0.5 while the UI surface is small; translation work itself was
scheduled at 0.9.

Choosing a framework now means wrapping every string in the web app and every
user-facing API message, and committing to a catalog workflow, a locale switcher, a
plural and gender policy, and right-to-left layout review. None of that moves the
0.5 charter (a scheduling-first adoption release), and the UI copy is still changing
weekly, so extracted catalogs would churn constantly and go stale.

## Decision

1. **Defer i18n and l10n to after 1.0.** No framework, extraction tooling, locale
   switcher or translated catalogs ship before 1.0.
2. **Revisit at 1.0 planning**, or earlier if a real user report or contributor offer
   makes translation the adoption blocker. Choosing the framework is then its own ADR.
3. **Until then, contributors keep later i18n cheap** by following these constraints.

### Constraints for contributors now

- Write **US English** copy (already a project rule), in one place per message, with no
  copy that depends on English word order being reused elsewhere.
- **Never build a sentence by concatenating fragments** (`"Assigned " + n + " tasks"`).
  Use one template per whole sentence so a translator can reorder it, and handle
  singular and plural in that template rather than by appending an `s`.
- **Do not store or compare on display strings.** Branch on server enum values and ids,
  never on the label text. The API already returns codes (`code` fields, enums) next to
  prose, and new endpoints must keep doing so.
- **Format dates, numbers and durations with `Intl`** (`Intl.DateTimeFormat`,
  `Intl.NumberFormat`), not hand-built strings. Pass the locale through one helper
  rather than hardcoding `'en-US'` at the call site.
- **Keep user-visible strings out of logic.** Prefer a copy constant or a small
  component to a string literal buried in a hook or a reducer.
- **Do not bake in LTR geometry**: prefer logical Tailwind utilities (`ms-`, `me-`,
  `ps-`, `pe-`, `text-start`) in new UI.
- **Do not render text into images or canvas without a path to change it.** The Gantt
  canvas draws text through shared helpers; keep it that way.
- **Keep identifiers, enum values, file formats and API field names in English**; they
  are protocol, not copy.

## What the codebase does today

Measured against `main` at the time of writing:

- Web: 28 non-test files under `packages/web/src` use `Intl` or `toLocale*`
  (`rg -l 'Intl\.|toLocale'`, excluding `*.test.*`, `__tests__/` and `test/`; 38
  files including tests). The most common call is a bare `toLocaleString()` that
  follows the browser locale (`rg -o 'toLocaleString\(\)'`: 38 sites outside tests,
  42 with them). Six sites build an `Intl.DateTimeFormat` and two an
  `Intl.NumberFormat` (`rg -o 'new Intl\.<Name>'`, non-test). The literal `'en-US'`
  appears 11 times in 7 non-test files, 9 of them as the locale argument of an
  `Intl.*` or `toLocale*` call (single-line calls only; a multi-line call is
  missed). So number and date output already follows the viewer's locale in places
  and is pinned to US English in others; the two are not reconciled.
- Web: `index.html` sets `<html lang="en">`.
- API: `USE_I18N = True` and `LANGUAGE_CODE = "en-us"`; there are no translation
  catalogs, so error messages are English literals.
- Sentence concatenation, plural suffixes and string-keyed branching exist in places;
  this ADR does not audit or fix them.

## Consequences

- No adoption claim of localized UI before 1.0; the docs and positioning should not imply
  one.
- A later framework adoption still means touching every string. The constraints above
  limit the rework to extraction rather than restructuring, but do not remove it.
- The mixed `Intl` and pinned `'en-US'` date and number formatting is known and left as
  is; consolidating it behind one locale helper is the first step of any future effort
  and is not filed here.

## Alternatives considered

- **Adopt a framework now** (message extraction and a locale switch). Rejected: copy is
  still churning, the maintenance cost lands before any translator exists, and it does
  not serve the 0.5 charter.
- **Defer with no recorded constraints.** Rejected: that is the silent gap #728 describes,
  and it lets contributors bake in assumptions that make the later change expensive.
