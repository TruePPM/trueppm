# Rule 493 — One shared filter bar, and the server decides what matches

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

Grid, Board and Schedule filter tasks through one component, `FilterBar`, fed by one hook,
`useViewFilters` (`packages/web/src/components/filters/shared/`, ADR-1697).

- **`sharedFilters.ts` is the only reader and writer of the shared URL keys** (`q`, `owner`,
  `status`, `label`, `due`, `sprint`, `epic`, `critical`, `blocked`). A view never parses
  them itself, and never adds a second name for one.
- **A view never evaluates a filter.** It shows or dims by `view.ids`, which the server
  returned. `null` means show every row. A client predicate would disagree with the server on
  "today" and on fields the reader is not allowed to see.
- **What a view cannot apply is a row in the capability table, not an `if` in the view.** The
  value stays as a dashed chip with a `⊘` and the reason in words, still counts on the Filter
  button, and is not sent to the match read. Never drop it silently.
- **`sprint` in the URL means someone picked it.** An automatic default is applied but not
  written there, because links carry the key to other views as a filter.
- **Links between the three views go through `useCarriedFilters`.** A filter that only one view
  understands belongs under "This view only" and is not carried.
- **Chips give way before controls do.** They collapse to "+N more"; they never wrap the
  toolbar or push a button out of it. On a phone they scroll sideways at 44px with the short
  label.
- **States:** skeleton before an opening filter is answered (never unfiltered rows),
  "Filtering…" with the last result while a change is answered, and "Filter not applied,
  showing all" with Retry when the first read fails.
