# Rule 516 — A native `<select>` states its own font size, 13px or more

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the headline; this file carries the full text (#5657).

Use `text-sm`, or `text-[13px]` under `features/settings/`, in the `<select>`'s own `className`. An inherited size does not count.

Chrome on macOS draws the option list as a native menu, at the `<select>`'s computed font size times the page zoom, cut to a whole number. A 12px select at 90% zoom gets a 10pt menu, next to 13pt system menus. A class on `<option>` does nothing.

Rule 118's 10 to 11px settings exception does not cover a `<select>`.

The closed control grows with its list, so check the row or cell that holds it.

`src/test/nativeSelectSize.conformance.test.ts` reads the source and fails on a smaller or missing size. Its floor is 13px, so older 13px selects outside settings still pass; a new one there uses `text-sm`. It excepts only selects reachable through the frozen v1 board.
