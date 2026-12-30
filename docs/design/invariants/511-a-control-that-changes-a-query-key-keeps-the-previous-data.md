# Rule 511 — A control that changes a query key keeps the previous data, so it never unmounts

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the headline; this file carries the full text (#5609).

When a checkbox, picker or toggle changes a query key, the query uses `placeholderData: keepPreviousData`. Falling back to the loading skeleton unmounts the focused control and drops focus to the body. Mark the stale region `aria-busy` while the new data is in flight.
