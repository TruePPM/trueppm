# Rule 464 — Over-allocation renders through the shared Overalloc primitives, with ▲ and color

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Signal encoding*. The index carries the rule's headline; this file carries its full text (#1235, #4761).

**Scope.** This rule governs the surfaces that have been migrated: `CardAssignees`, `ResourceOverallocationDrawer`, `LoadHeatMap`, `RmHome`/`PeoplePage`, the project Resources views (`ResourceCell`, `HeatmapCell`, `HeatmapCellDrawer`, `ResourcesHeatmap`, `AllocationSpan`, `ResourceAllocationTimeline`, `AllocationEditPopover`, the `ResourceView` legend), `ProgramResourcesPage`, the project Team list (`RosterList`) and the pre-save conflict panel (`AllocationVerdictPanel`), and the task surfaces `ResourceAssignmentSection` (the `resource_overallocated` warning only; the skill-mismatch warning in the same banner does not) and `TaskSummaryStrip` (the owner chip). Two treatments stay outside it on purpose: `page2/Avatar` (the shell v2 Pass 2 risk glyph, since red there means critical or blocked only) and the aggregate head counts (`ResourcesKpiRow`, the `HeatmapPage` pill, the `ResourceToolbar` count chip, the `ResourceView` timeline status-bar count), which count people and mark none. The list is not exhaustive.

**A migrated surface that says a person is over capacity renders `OverallocBadge` (a corner `marker` on an avatar, a `chip` with a value, or a bare `glyph` in the caller's color on a cell, bar or row that states the verdict itself) or `OverallocBanner` (a count line) from `src/components/Overalloc.tsx`. Each pairs the ▲ glyph with the critical color, never color alone (rule 120). A load heat-map cell bins the server's `load_pct` with `loadBand` (`src/features/people/loadBand.ts`), whose two over bands carry the ▲ in the cell; it never derives a load or an over-allocated verdict from hours.**

**Known exceptions on migrated surfaces.**

- `ResourceAssignmentSection` and `TaskSummaryStrip` draw the glyph in the at-risk tone, not the critical color: both are advisories.
- `HeatmapCell` fills its cells with hardcoded `rgba` values from `src/features/resource/cellColor.ts`, not `heatFill` / `heatInk` (clause (d)).
- Several surfaces compute the over-allocation verdict in the browser instead of drawing a server flag (clause (a)): `HeatmapCell`, `ResourcesHeatmap` and `HeatmapCellDrawer` compare the utilization percent with 100, and `ResourceAllocationTimeline` and `ProgramResourcesPage` derive it from assignment units against max units (`detectOverallocatedAssignments` in `resourceUtils.ts`). `AllocationEditPopover` compares the unsaved units with max units for its pre-save warning.

**Why.** Over-allocation was a color-only red dot on the board card, a tinted pill elsewhere, and a third treatment planned for the resources page (#1235). A dot that differs only by color fails WCAG 1.4.1 and reads three ways on three screens. The Pass 1 heat map legend (`<40 · 40–59 · 60–79 · 80–100 · ▲ 101–115 · ▲ >115`) already writes the glyph into the language, so the glyph is the shared part.

**How to apply.**

- (a) The verdict is the server's: `overallocated`, `over_allocated_count`, or a peak factor the caller already has. The primitives only draw it.
- (a2) A load, peak or ceiling the server sends as null with reason `withheld` is written "Withheld", never 0 and never blank: both read as "has room". The ▲ still shows when the server says `over`.
- (b) `OverallocBadge variant="marker"` and `variant="glyph"` are `aria-hidden`; the element they sit on owns the accessible name ("Pat Chen, overallocated").
- (c) `OverallocBanner` renders nothing at zero.
- (d) Heat-map cells use the chart-layer palette tokens (`heatFill` / `heatInk`, #4767), never a color defined in the component.

Reference: `src/components/Overalloc.tsx`, `src/features/people/LoadHeatMap.tsx`, `src/features/board/card/CardAssignees.tsx`.
