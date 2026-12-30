# Rule 510 — A persistent Schedule status chip never covers the date-tier header, and its actions are at least 24px

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the headline; this file carries the full text (#5609).

A chip that stays on screen (the drawn-baseline name, ADR-1756 U2) lives in its own container at the bottom right of the canvas, never in the timeline header band where it can cover a date tier. A floating card anchored to the same edge (the v1 legend) is lifted above it. Its actions are at least 24px high and wide (WCAG 2.5.8), 44px under `[@media(pointer:coarse)]`. Its `aria-live` node (not `role="status"`, which the Schedule already uses for transient status) stays mounted while there is nothing to say, so the next message is announced.
