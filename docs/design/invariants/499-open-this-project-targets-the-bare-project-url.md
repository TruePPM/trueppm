# Rule 499 — "Open this project" targets the bare project URL

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

A link whose meaning is "open this project" (a rail row, a pin, a Work or project list
row, a command-palette project, a project name in a cross-project list) targets
`projectPath(project)` with no view segment. `ProjectLanding` is the one place that
decides the view: the last view used there if the user can still see it, else the role
lens's default, else Overview.

A link names a view only when it means that view: a health or forecast drill, a
deep link to an object, a sibling-project switch that keeps the current view, a
breadcrumb inside the project (the bare URL would return to the page you are on),
or a project that was just created or imported.
