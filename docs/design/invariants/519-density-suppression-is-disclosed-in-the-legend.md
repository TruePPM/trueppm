# Rule 519 — A mark the Schedule chart leaves out for density is disclosed in the legend, from the function that left it out

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the headline; this file carries the full text (#5134, ADR-1485).

**When a crowded or zoomed-out chart stops drawing a class of mark, the legend says which one, and how many where a count exists.** A missing arrow reads as "these tasks are not linked", which is false.

- **One function decides.** The engine draws by `resolveDensity` (`engine/ganttLayers.ts`) and the legend counts by it (`useScheduleDensity`). A threshold added to only one of them makes the legend wrong.
- **Every legend placement gets it.** `ScheduleLegendV2` mounts in the toolbar and in the timeline header. Pass `density` to both.
- **Only density counts.** A link hidden because an end is folded away, or because links are switched off, is not in the number.
- **The start is announced, the count is not.** One always-mounted `role="status"` region says what is now left out, in words that do not change while only the count moves. Selecting a task must not be read out as news.
- **There is a way out**: "All links and labels" in the More menu turns density thinning off. It does not undo stubs or bundles, so no copy may say it draws everything. Critical links are never left out, and the selected task's chain always comes back, whether it was selected in the outline or on the chart.

**A link drawn as something shorter says so where it is drawn, not in the legend (#5134).** A link longer than two chart widths becomes a stub at each end (`LinkStubLayer`), and more than six lines into one task become one line marked `×9`. Each stub is a real button whose name starts with its visible text, names the far task and its date, and moves focus to that row; the set is one Tab stop moved by the arrow keys. A stub sits at the bar edge its link type meets (start for an SS or SF predecessor, finish for an FF or SF successor) and names the far task's date at the other end, as the line would; it is 44px wide on a coarse pointer. `planLinkStubs` is the only place that decides which links are stubbed: the engine is handed its ids (`setLinkStubs`) and the room the stubs take, so the line and the stub can never both be drawn or both be missing. A critical line, and any line at a selected or hovered task, is never folded into a count.
