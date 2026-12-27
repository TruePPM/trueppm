# Rule 503 — Every task delete goes through `useTaskDelete`: at once, no confirmation, one toast from the server's receipt

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Toasts and notifications*. The index carries the rule's headline; this file carries its full text (ADR-1719).

**A view that deletes a task calls `deleteTasks` from `features/taskDelete/useTaskDelete.ts` and does nothing else about it: no dialog, no toast of its own, no count it worked out itself.**

**Why.** Board, Grid and Schedule each had their own guard and their own wording, and only two could undo. The words claimed what the client believed went with a task; the server knows.

**How to apply.**
- Several tasks are one call, so they are one change with one Undo. Never loop over `deleteTasks`.
- If the toast needs a fact the receipt does not carry, add it to the receipt.
- The row, card or button that had focus is about to go: move focus to a neighbor before calling (rule 368). The toast never takes it.
- A view with no undo stack of its own calls `useDeleteUndoKey`. The Schedule reaches the same deletes through its trail.
- A menu on one task is `TaskDeleteMenu` or `TaskActionsMenu`, shown only when the server says `can_delete`.
- Deleting a project, a program or another object is not covered: those keep their own confirmation.
