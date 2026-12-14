# Rule 487 — A control or dialog inside a clickable row keeps its own activation keys

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Dialogs, focus and keyboard*. The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

A `role="button"` row that opens something on Enter/Space, and calls
`preventDefault()` to do it, also receives those keys from every control rendered
inside it. The child button is never pressed: the row opens instead. `onClick` with
`stopPropagation()` does not help, because the keydown is what is canceled.

- A control inside such a row stops propagation of `Enter` and `Space` keydown.
- A dialog opened from it is portaled to `document.body` **and** still stops those
  keys (and click and pointerdown), because React bubbles events through portals.
- Do not stop `Escape` or `Tab`: `useFocusTrap` listens for them on `document`.

Reference: `features/project/backlog/SprintCommitButton.tsx`,
`features/project/backlog/NotReadyDialog.tsx` (#2699).
