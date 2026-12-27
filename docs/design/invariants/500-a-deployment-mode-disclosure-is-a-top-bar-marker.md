# Rule 500 — A deployment-mode disclosure is a top-bar marker, never a chrome row

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

A fact that holds for the whole session (the read-only demo today, a preview build
tomorrow) is disclosed by a marker button in the top bar that opens an explainer: a
dialog on desktop, a sheet on a phone. It never takes a row. Row 3 is the view's
toolbar, and a standing band there hides Filter from the person trying the product.

- The marker is dashed and neutral, not a warning, and is **not** a `StatusSlot`
  candidate, so it never competes with a sync state for the label.
- Everything the disclosure offers (edition, reset time, next step) lives in the
  explainer. Only the next step ("Try it") may sit beside the marker, from 640 px
  (`min-[640px]:`, because `sm:` is 375 px in this project).
- It is a withdrawal (rule 379) and has no live region (rule 428).
- Where the v1 top bar has no room for it on a phone, controls whose only use is a
  write the mode refuses give way first.

Origin: #4502 (Pass 6 frames 2A/2B), replacing the 44px `DemoModeBar`.
