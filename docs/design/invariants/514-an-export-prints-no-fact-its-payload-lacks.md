# Rule 514 — A printed artifact states no fact its payload lacks

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

A PDF or print sheet leaves the app: nobody can hover it, refresh it or ask what a
default meant. So a value the payload does not serve is omitted or printed as an
em-dash, and never as the type's zero.

- A transform may give an absent field a placeholder (`progress: 0`,
  `status: 'NOT_STARTED'`) to satisfy a canvas type. A print surface that reuses
  that transform must not print it, and must not derive a verdict from it (0%,
  "overdue", "on track", "met").
- A failed read prints as unknown, not as "0 open risks".
- A legend names only what the payload supports.

Origin: #1292. The program schedule payload has no progress or status, and the
shared sheet would otherwise have called every past-dated bar overdue.
