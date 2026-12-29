# Rule 509 — A settings nav row is `advanced` unless nearly every install, program or project has to decide it; Advanced groups come last and the page renders its sections in rail order.

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Iconography*. The index carries the rule's headline; this file carries its full text (#3744, ADR-0653 amendment). Binding everywhere, not only on the surface that produced it.

**A settings nav row is `advanced` unless nearly every install, program or project has to decide it; Advanced groups come last and the page renders its sections in rail order (#3718).** Four parts:

(a) **The test for Common is what the page controls, not how good the page is.** Common holds what has to be decided before the scope is usable (identity, people, way of working, which days count, and mail at workspace scope so invitations arrive) plus the one list people come back to while working (project Labels). A policy with a working default, an operator status, a report and an occasional act (publish, export, archive) are Advanced. Keep each Common list at six rows or fewer; a new settings page starts in Advanced.

(b) **A tier is `tier: 'advanced'` on the nav group**, in the pure builders (`buildProjectSettingsNav`, `buildProgramSettingsNav`, `buildWorkspaceNavGroups`). `SettingsShell` renders the one disclosure; no page builds its own. A rail with no advanced group renders no disclosure (the project member rail).

(c) **Rail order is page order.** `useScrollSpy` walks the ids in rail order and stops at the first section still below the line, so a section rendered out of order highlights the wrong row. Move the `<SettingsSection>` when you move the row.

(d) **Folding never hides where the reader is, or a search result.** Advanced opens on arrival by scroll, deep link or ⌘K; closed by hand, it names the current section; while the filter has text there are no tiers. It is not closed automatically on the way out, because that would unmount a row that may hold focus.

Reference: `features/settings/SettingsShell.tsx`, `features/settings/settingsNavTiers.test.tsx`.
