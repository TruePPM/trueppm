---
name: brand
model: sonnet
description: >
  TruePPM brand and design system reference. Use when writing any frontend code
  (React web, React Native mobile) to find the current colors, typography, spacing,
  components, interactions, and WCAG 2.1 AA rules. Points to Design System v2, the
  single source of truth (docs/design/v2-golden-standard.md); it restates no values.
---

# TruePPM Brand & Design System (v2)

This skill is a **pointer, not a copy**. It holds no hex values or size tables, because
a second copy drifts. **`docs/design/v2-golden-standard.md` is the single authoritative
description of the design system** (decision record: ADR-0126). Read it before writing
frontend code, then read the token source you need.

## Where each thing lives

| Question | Read |
|---|---|
| The system: color roles, type, component kit, status vocabulary, motion, theming, IA | `docs/design/v2-golden-standard.md` |
| Token values, light and dark | `packages/web/src/styles/globals.css` |
| Tailwind token names, breakpoints, radii, shadows, durations, font families | `packages/web/tailwind.config.ts` |
| Binding web rules (numbered) | `packages/web/CLAUDE.md` |
| Schedule canvas colors and geometry | `packages/web/src/features/schedule/engine/` |
| Logo, mark, wordmark, favicon, usage limits | `packages/web/brand/README.md` |
| Mobile app tokens (colors, type, spacing, radii) | `packages/web/brand/tokens.json`, imported by `packages/mobile/tailwind.config.js` and `packages/mobile/src/theme/tokens.ts`; read the contrast warning in that config's header |
| Trademark use | `packages/web/brand/TRADEMARK.md` |
| Shell v2 (`features/shell2/`, `p1` token family) | ADR-1298 |

If two sources disagree about the app UI, the order is: the golden standard (with the
accessibility reconciliation in ADR-0126), then `globals.css` and `tailwind.config.ts`.
For the web app, `packages/web/brand/` governs identity assets only; its cool neutral
surfaces are not the web app surfaces. The mobile app is the exception: it takes its UI
tokens from `brand/tokens.json`.

Shell v2 is off by default, and the golden standard does not describe it. For work under
`features/shell2/`, follow ADR-1298. #4758 covers making it the default and rewriting
this skill around it.

## Reminders that do not depend on a value

- Use tokens, never a hex literal in a component (web rule 8).
- Sage has two roles: fill/accent and text/border/ring use different shades (ADR-0126 §3).
- Color is signal, never decoration, and never the only indicator. A dot is health, a
  pill or chip is state.
- Borders over shadows. Shadow is for popovers, drawers, modals, the command palette
  and toasts.
- Display, UI and data text use three different families (web rule 148).
- Light, Dark and Auto all have to work. Never hardcode a surface for one theme.

## Contrast on colored fills

Check text on a colored fill in both themes. White on a mid-tone fill often fails
WCAG 1.4.3 at small label sizes, and dark-theme fills are lighter still, so they usually
need ink text.

## Accessibility checklist (every component)

- Interactive elements have a role, an accessible name and a visible focus ring
  (web rule 4), in a logical tab order.
- Touch targets are at least 44×44px (web rule 5; see the rules for the exceptions).
- Dynamic results (schedule recalculation, sync) are announced with a live region.
- Animations respect `prefers-reduced-motion`.

The `accessibility` skill holds the full WCAG 2.2 AA review.
