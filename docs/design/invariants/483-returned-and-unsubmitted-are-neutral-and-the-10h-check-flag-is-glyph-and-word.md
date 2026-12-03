# Rule 483 — Returned and Not submitted are neutral; the 10h check flag is glyph and word

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

Two rules for the timesheet states (ADR-1495, #4812), true of any surface that shows a week's review state.

1. **Returned and Not submitted are neutral outlines, not red.** A returned week is a request to correct, and an unsubmitted week is the person's own work in progress. Neither is critical or blocked, and red means critical or blocked only. Both render as a neutral chip with a glyph and the state word, and a returned week's banner uses the info tone. A refused submit or review conflict uses the risk (caution) tone with a glyph and a word, never the critical token.
2. **A day total over 10 hours carries the ◆ check flag and an outline.** The flag is the glyph (`aria-hidden`) plus the word "Check" (or an `aria-label` that says "over 10 hours: check"), and the cell is outlined. Color is never the only signal. The flag asks a person to look; it never blocks a save or an approval.
