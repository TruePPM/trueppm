# Rule 486 — An async action whose only output is its own trigger's label needs a live region, and a busy trigger uses `aria-disabled`, never `disabled`

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

`disabled` removes the button from the focus order, so the browser blurs the control the user
just activated and focus falls to `<body>` for the whole request. A result written into the
button's name (`Delivered`, `Failed 400`, `Synced`) is not a status message: the name is read
on focus only (WCAG 4.1.3). A `getByText` assertion passes over both failures.

Use `aria-disabled` with an early return in the handler, and one `sr-only` `role="status"`
region mounted unconditionally beside the control (rule 297), with its text set on the
terminal result. This is the counterpart of rule 220, which forbids a ticking name on a live
region. Before waiving it, confirm a second channel really exists: a sibling status line that
the mutation's `invalidateQueries` key does not match is not one.

Reference: `components/import/CsvImportWizard.tsx` (the region), `WebhooksManager.tsx`'s `TestButton`.
