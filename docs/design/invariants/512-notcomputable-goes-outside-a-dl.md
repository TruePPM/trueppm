# Rule 512 — `NotComputable` goes outside a `<dl>`

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the headline; this file carries the full text (#5609).

A `<dl>` holds only `dt`/`dd` pairs (optionally wrapped in a `div`). `NotComputable` is neither, so when a figure cannot be computed, leave its tile out of the list and render `NotComputable` beside it.
