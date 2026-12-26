# Rule 497 — Route and panel code splits use `lazyWithPreload`, never `React.lazy`

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Surface states*. The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

**Every code-split route, and every code-split page or tab panel inside one, is declared with `lazyWithPreload` (`src/lib/preloadableLazy.ts`). A declaration the signed-in user is likely to visit next also names its `preload` group (`shell`, `project`, `program`, `workspace-settings` or `workspace-admin`).**

**Why.** `React.lazy` suspends on its first render even when the module is already on the device, which commits the Suspense fallback, and React 19 keeps a just-shown fallback up for 300 ms. The page's own queries start only when it mounts, so its data waits out the hold too (#5543). `lazyWithPreload` renders synchronously once the module has loaded, and `useRoutePreload` (`src/lib/routePreload.ts`) loads the declared groups in idle time after startup.

**How to apply.**

1. The `preload` group on the declaration is the whole preload list. Do not add a second list of import paths elsewhere.
2. Public, auth and one-off redirect routes use the helper with no group.
3. A view that only one shell version renders or links to passes `when`, so the other version's bundle is not fetched. This includes the panels inside such a page.
4. A group loads only while something calls `useRoutePreload` for it. `ShellGate` asks for the two workspace settings groups, for a workspace admin only, from the role already cached (it never fetches one): `workspace-admin` (the `/settings` page, behind `RequireWorkspaceAdmin`) anywhere in the app, and `workspace-settings` (its sub-pages) on a `/settings` page. No other group is filtered by role: `ProgramSettingsPage`, `ProjectSettingsPage`, `RatesPanel` and `GrantsPanel` load with their groups for every role.
5. Never call `import()` from a background task directly: go through `importInBackground` (`src/lib/chunkReload.ts`), or a failed chunk nobody asked for reloads the page (ADR-1249).
6. A widget that is deliberately deferred until the user opens it (the Recharts panels) may stay on `React.lazy`: preloading it would spend the bytes the split exists to save.
