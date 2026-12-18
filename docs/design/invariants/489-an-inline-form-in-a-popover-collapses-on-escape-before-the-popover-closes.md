# Rule 489 — An inline form in a popover collapses on Escape before the popover closes

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

A popover action that expands an inline form (the board card popover's **Log time**, #609)
follows four rules:

1. The form's first field takes focus on open; the trigger carries `aria-expanded`.
2. Escape inside the form collapses it (stopping propagation so the popover's document-level
   Escape listener does not also fire) and returns focus to the trigger. A second Escape closes
   the popover.
3. Cancel does the same as Escape. A refusal from the server renders inline as `role="alert"`
   and keeps the form open with the user's input.
4. A success confirmation that must outlive the popover goes through the toast host, which is
   an `aria-live` region mounted above it. A live region inside the popover is unmounted by the
   same close that is meant to trigger the announcement.
