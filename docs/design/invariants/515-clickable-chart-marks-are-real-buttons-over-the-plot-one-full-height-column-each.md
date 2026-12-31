# Rule 515 — Clickable chart marks are real buttons laid over the plot, one full-height column each

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Accessibility floors*. The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

**A chart mark that can be activated is a native `<button>` laid over the plot, never a focusable or clickable node inside an `svg` with `role="img"` (whose children are presentational).**

- The hit area is the whole column, so a short or empty mark is as easy to hit as a tall one.
- The marks share one roving tab stop; arrow keys, Home and End move focus only, activation commits (rules 167, 280).
- Each button's accessible name is the full sentence the visible readout shows, so no live region is needed and a hover readout elsewhere in `ChartFrame` stays quiet (rule 220).
- A column narrower than the 44px touch floor (rule 5) is tolerated only where the column count is set by the data; keep the full plot height.

Reference: `features/charts/HistogramChart.tsx` (#5654).
