# Rule 113 — Toolbar root must be flex flex-nowrap — wrapping to multiple rows is a bug

> **Decision record.** Moved out of `packages/web/CLAUDE.md` by #2433 (ADR-0653): precedent bound to one surface, not a general invariant. It is still binding for the surface it governs.
>
> Original section: *Toolbar Responsive Rules (Issue #568)*

**Toolbar root must be `flex flex-nowrap` — wrapping to multiple rows is a bug.** The fixed height is `h-10` for view-level toolbars (Schedule, Board, Resource) and `h-7` for sub-toolbars (GanttToolbar secondary row). If a toolbar wraps, it is missing breakpoint collapse rules (rule 111). `flex-nowrap` is explicit so lint / visual review surfaces the problem immediately rather than silently producing a two-row layout. **Documented carve-out (#1708, narrowed by #1710): the Grid `Toolbar` (`features/grid/GridView.tsx`) still `flex-wrap`s below `md`.** Its secondary controls (select-all, + Child, expand/collapse, CSV) collapse into `ToolbarOverflowMenu` per rules 110–112, but the search field and the Owner/Status/Label facet triggers cannot share one phone row. The root therefore keeps `min-h-9 md:h-9` and `md:flex-nowrap`. Do **not** set `flex-nowrap` at all widths until the facets have their own phone treatment — that reintroduces the overlap.
