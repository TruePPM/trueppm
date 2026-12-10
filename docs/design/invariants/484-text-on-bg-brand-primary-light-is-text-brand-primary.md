# Rule 484 — Text on `bg-brand-primary-light` is `text-brand-primary`, never `-dark`

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

The sage tint is `#D3ECE0` (sage-100) in light and `#1B3D2F` (sage-900) in dark (#5224).
`text-brand-primary` meets 4.5:1 on it in both themes (about 4.8:1 light, 5.1:1 dark).
`text-brand-primary-dark` is the hover/pressed token: in dark it is `#4FA884`, 4.1:1 on
the tint, so it is not a text color there. The earlier dark tint (sage-800) put even
`text-brand-primary` at 3.49:1. Change the token, not the call sites, if the pairing
ever fails again.
