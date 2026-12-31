# Rule 515 — A toast Undo that writes refuses offline and comes back

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

Offline, TanStack Query pauses a mutation and sends it later, with nothing on screen.
So a toast Undo that writes to the server goes through `whenOnline` (`lib/offlineUndo.ts`):

- The press is refused with "You’re offline — nothing was changed. Undo comes back
  when you reconnect."
- Pressing closed the toast, and a phone may have no other way back, so the toast is
  offered again on the `online` event.
- An Undo that needs no connection (discarding a queued entry) passes `local`, and its
  mutation sets `networkMode: 'always'` so it is not paused.
- An Undo with a time limit offers no spent Undo when it returns: the delete toast
  comes back with "In Trash".

`src/test/undoOffline.conformance.test.ts` fails a file that offers `label: 'Undo'`
without `whenOnline` or a listed reason. It does not prove behavior: each site also has
a test that presses its Undo offline (`src/test/pressOffline.ts`).

Origin: #5618.
