# Rule 502 — The shell v2 Board has one toolbar row, and a signal never becomes a band

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

The Board opened on five rows of chrome because each new fact (scope added, sprint header,
closed, offline) arrived as one more row. The row order is fixed: sprint line, Filter, Group,
Density, ⋯, Backlog, Add card.

- **A new Board signal is a chip in the sprint line or a line under the column headers**
  (`notices` in `v2/Board2Page.tsx`). Nothing is added above the headers.
- **The toolbar never wraps from 768px up.** When filter chips need the room, the sprint line
  gives up its bar, its points and its chips' words (`tight`), never a control. A new control
  has to pass the fit test in `e2e/board-v2.spec.ts` at 1440, 1280 and 1024.
- **The sprint card overlays the board.** It opens itself once per person per sprint, recorded
  on the server, and takes no focus then (rule 457). Escape returns focus to the sprint name.
  On a phone it is a sheet, which does take focus because it is modal.
- **A column has a 152px floor.** Do not go below it to fit one more status: Done folds from
  seven columns on (`isDoneCollapsed`), and folding gives its width back.
- **Named lanes are a second tier of the column header, not a band.** A split column keeps its
  heading, count and limit, spanning its lanes, and each lane has its own beneath
  (`BoardLaneHeadRow`). The tier is drawn only on a board that has lanes. Each lane keeps the
  152px floor, so a board with more lanes than fit scrolls sideways (`boardLanes.minWidth`),
  and lanes count towards the seven at which Done folds.
- **An empty Backlog has no pane.** Its toggle shows `0`, says "Backlog is empty", and is still
  a drop target, so a card can always be unplanned.
- **What a person sets is stored in `board_prefs`** through `useBoardPrefs`, not in
  `localStorage`. An absent key means the Board's default, so never write a default back.
- **A card is one button, so everything on it is static text.** It is named by its title and
  status chips and *described* by its fields (`aria-describedby`), so arrowing across the board
  does not read every field of every card. A new field is a fact in `cardFacts`
  (`v2/boardCardFacts.ts`): words with a unit, `◆` only when it needs watching, and nothing at
  all when the task does not have it. Compact stays one line.
