# Rule 498 — A page hook and its intent prefetch build from one query-options factory

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Controls and composition*. The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

**A read that navigation warms on intent is declared once, as an exported `…QueryOptions()` factory, and both the page's hook and the prefetch build from it with the same initial arguments.** A prefetch under a different key or params does not save a request, it adds one. `hooks/destinationPrefetch.ts` is the list; `hooks/useIntentPrefetch.ts` is the only trigger.

- Warm the read the destination's first visible content waits for. A read the surrounding chrome already observes is held already, so prefetching it saves nothing (`/settings#members` waits for members and invites, not `/workspace/`).
- A page that changes what it reads on first render (a new default filter, a persisted filter) changes the prefetch in the same commit. Export the default as a constant and use it in both places.
- Each destination has a key-parity test: prefetch, mount the page's hook on the same client, assert one request (`destinationPrefetch.test.tsx`).
- Never prefetch a read with `gcTime: 0` (rates, grants), a read the viewer may not have (gate on an already-loaded verdict; never fetch to find out), or a heavy project read.
- Do not change a `staleTime` to make a prefetch count. Fresh data is not requested again; data that is stale on mount is the page's business.
- The trigger dwells on hover and focus, fires at once on press, and does nothing on data saver, 2G, offline, when signed out, or once the session is known to be expired. A failure is silent.
- `Tooltip` replaces its child's pointer and focus handlers, so put the intent handlers on a `contents` wrapper around it.
