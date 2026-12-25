# Rule 495 — An empty state may blame a filter, lens or scope only when removing it would show something

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Product boundary*. The index carries the rule's headline; this file carries its full text (#3744, ADR-0653 amendment). Binding everywhere, not only on the surface that produced it.

**An empty state may blame a filter, lens or scope only when removing it would show something, and every layout of the surface reads that reason from one function.**

**Why.** The board decided why it was empty in several places, each with its own conditions. Each fix corrected the reported state and left a sibling wrong: a filter blamed when every card was in the backlog, tasks in no sprint reported as "in other sprints", a phone that did not say what the desktop said (#1413, #3134).

**How to apply.** Write one pure function that returns the reason as a discriminated union, and let the copy and the button follow from the reason. Settle "nothing here could be shown at all" before any filter or scope. Count only what the user will see after pressing the button, and make the button remove every cause its sentence implies. Test the function over the whole state space against an independent model of what is shown, not only the reported states.

Reference: `emptyReason()` in `packages/web/src/features/board/boardView/emptyReason.ts`, read by the desktop lanes, the phone columns and the queue. Related: rule 177 (`EmptyState` anatomy), rule 404 (a disclosure gated on the condition, not on emptiness).
