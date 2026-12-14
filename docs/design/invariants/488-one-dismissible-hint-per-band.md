# Rule 488 — One dismissible hint per band, and no overlay opens unasked over the work surface

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text.

Hint and notice strips that share a band under a work surface are arbitrated so only one
draws (the Schedule uses `features/schedule/buildMode/bottomHint.ts`). A held-back hint
keeps its own dismissal state and shows once the one above it is dismissed. A panel that
floats over the work surface (the Schedule legend) is closed until the user opens it, and
an explicit stored choice wins. Found in #5358: three stacked strips and an open legend
left the timeline hidden.
