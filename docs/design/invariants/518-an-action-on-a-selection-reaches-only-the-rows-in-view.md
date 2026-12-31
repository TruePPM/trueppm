# Rule 518 — An action on a selection reaches only the rows in view

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

A multi-selection outlives a fold or a filter, so it can hold rows the reader cannot see.
An action that writes to the selection, and a count that describes it, read only the rows
on the list:

- Keep the selection itself. Showing a row again brings it back.
- Filter at the moment of the action, through one helper (`selectionInView` in the
  Schedule), not a copy of the filter per action.
- The count beside an action is the number of rows that action reaches.
- A folded phase that is itself selected is in view, and an action on it covers its
  children: the phase is the thing acted on.

Origin: #5659.
