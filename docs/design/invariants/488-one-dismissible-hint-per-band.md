# Rule 488 — The four Schedule hint strips share one slot, and no overlay opens unasked over the work surface

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text.

Dismissible hints that share a band under a work surface are arbitrated so only one
draws. On the Schedule, `features/schedule/buildMode/bottomHint.ts` arbitrates four strips:
the group/ungroup outcome, the became-a-phase notice, the how-to bar and the Next strip.
The date-change (`ScheduleReconcileStrip`) and re-forecast (`ReforecastPanel`) notices are
not arbitrated and still show alongside. A held-back hint
keeps its own dismissal state and shows once the one above it is dismissed. A panel that
floats over the work surface (the Schedule legend) is closed until the user opens it, and
an explicit stored choice wins. Found in #5358: three stacked strips and an open legend
left the timeline hidden.
