---
name: brand
model: sonnet
description: >
  TruePPM brand and design system reference. Use when writing any frontend code
  (React web, React Native mobile) to find the current colors, typography, spacing,
  components, interactions, and WCAG 2.2 AA rules. Covers shell v2 and its `p1` token
  family, the current web design system; it points to the source of each value and
  restates none.
---

# TruePPM Brand & Design System (shell v2)

This skill is a **pointer, not a copy**. It holds no color values or size tables, because a
second copy drifts. The web app is **shell v2** (ADR-1298, the default since ADR-1774), and
its tokens are the **`p1` family**. Read ADR-1298, then the source you need.

## Where each thing lives

| Question | Read |
|---|---|
| What goes in the rail, the context header, the status slot; breakpoints | `docs/adr/1298-shell-v2-where-vs-how.md` |
| Token values, light and dark, and the contrast each pair promises | the `--p1-*` blocks in `packages/web/src/styles/globals.css` |
| Tailwind names (`p1-surface-1`, `p1-text-2`, ...), radii, durations, font families | `packages/web/tailwind.config.ts` |
| The contrast guarantees, as tests | `packages/web/src/styles/p1Tokens.test.ts` |
| Page frame, titles, tables, avatars, chips, empty / error / loading states | `packages/web/src/components/page2/`; rules 439 and 471 |
| Type steps (title, tile, section, body, meta) | `packages/web/src/components/page2/typeScale.ts` |
| Every kit primitive on one page | `/shell2/kit` in a running app |
| Binding web rules (numbered) | `packages/web/CLAUDE.md` |
| Schedule canvas colors and geometry | `packages/web/src/features/schedule/engine/` |
| The designs behind each page | `docs/design/pass1/`, `pass5/` and `pass6/` (an ADR wins where they differ) |
| Logo, mark, wordmark, favicon, usage limits | `packages/web/brand/README.md` |
| Mobile app tokens | `packages/web/brand/tokens.json`, imported by `packages/mobile/tailwind.config.js` and `packages/mobile/src/theme/tokens.ts`; read the contrast warning in that config's header |
| Trademark use | `packages/web/brand/TRADEMARK.md` |

If two sources disagree about the web app, the order is: ADR-1298 with its amendments and
ADR-1774, then the numbered rules, then `globals.css` and `tailwind.config.ts`.
`packages/web/brand/` governs identity assets only, except for the mobile app, which takes
its UI tokens from `brand/tokens.json`.

## Choosing a `p1` token: by role, not by shade

| Role | Token |
|---|---|
| The canvas behind the sheet; the rail | `p1-surface-0` |
| The sheet, and a card on it | `p1-surface-1`, with a `p1-hairline` border |
| Hover, wells, quiet strips | `p1-surface-2` |
| Selected | `p1-surface-3` |
| Primary, secondary and meta text | `p1-text-1`, `p1-text-2`, `p1-text-3` |
| An action or a selection | `p1-brand`, `p1-brand-hover`, `p1-brand-tint`; text on the fill is `p1-on-brand` |
| Critical path or blocked, and nothing else | `p1-critical`, `p1-critical-tint` |
| At risk | `p1-risk` for a fill or mark, `p1-risk-text` for words, `p1-risk-tint` |
| On track or success | `p1-ok`, `p1-ok-tint` |
| Neutral information | `p1-info`, `p1-info-tint` |
| Load up to 100% | `p1-heat-1` to `p1-heat-5`; `p1-load-1` to `p1-load-4` for text-derived fills |
| Over-allocation | `p1-over-1`, `p1-over-2`, with `p1-on-over` text |
| Focus ring | `p1-focus` |

- **Brand is never a status.** A sage button and a sage "on track" must not look alike, which
  is why success has its own token.
- `-tint` tokens, `hairline`, `hairline-strong` and `load-*` carry their own alpha. An opacity
  modifier (`/50`) does nothing useful on them.
- Color is never the only signal: pair it with a word, a glyph or a number (rules 440, 467).

## Reminders that do not depend on a value

- Use tokens, never a literal color in a component (rule 8).
- Borders over shadows. Shadow is for popovers, drawers, dialogs, the command palette and
  toasts (rule 1).
- Shell v2 chrome uses `font-display` for everything readable and the mono family for IDs,
  dates and tabular numbers only.
- Cards and panels inside the sheet query the `main` container, not the viewport.
- A navigation surface holds a fixed number of items (rule 436).
- Light, Dark and Auto all have to work. Check text on a colored fill in both.

## Pages that are not on `p1` yet

Many pages are shared with the previous shell and still use `neutral-*`, `brand-primary` and
`semantic-*`. Edit such a page in the family it already uses; do not mix two families in one
component. New pages and full redesigns use `p1`. `bg-app-canvas` resolves to the sheet's own
color inside shell v2, so a shared page needs no change for it.

The previous (v1) shell is a frozen opt-out that 0.6 removes. `docs/design/v2-golden-standard.md`
describes it. Read that file only to fix a v1-only surface.

## Accessibility checklist (every component)

- Interactive elements have a role, an accessible name and a visible focus ring:
  `ring-p1-focus` on `p1` surfaces, rule 4's ring elsewhere. The kit's `FOCUS_RING` and
  `HIT_44` (`components/page2/classes.ts`) carry both.
- Touch targets are at least 44×44px (rule 5; see the rules for the exceptions).
- Dynamic results (schedule recalculation, sync) are announced with a live region.
- Animations respect `prefers-reduced-motion`.

The `accessibility` skill holds the full WCAG 2.2 AA review.
