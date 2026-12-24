# Rule 494 — One hint row per view, and flow budgets

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

## One hint row per view

A view shows at most one row of hint, banner or coaching chrome above its content. A second
message replaces the first or waits for it to be dismissed. Stacked banners push the work
off the screen.

## Flow budgets

Measured on shell v2 at 1280×800 and 1440×900. A click or a key press counts as one
interaction; typing text does not.

| Task | Budget |
|---|---|
| Land and see health, overdue and blocked | 1 navigation |
| Find a task by name with ⌘K and open it | 2 interactions, one result row for the task |
| Reassign a task, from its open drawer | 2 interactions; the same owner in the drawer, Schedule and Board |
| Filter the Board by yourself or by a named person | 2 interactions |
| Switch Board, Schedule, Grid | the filter survives each switch |
| Move a card to the next column | 3 interactions |

On every view:

- Every open popover, menu and dialog lies inside the viewport.
- A task name on the Schedule or Grid shows at least about 20 characters at 1440, measured on
  the name element itself.

`packages/web/e2e/flow-walk.spec.ts` asserts these. A new feature meets them by default. A row
the product does not meet yet calls `test.fail()` right before the failing assertion, with the
blocking issue number, so the steps before it still have to pass and the row turns red when
the gap closes. Never raise a budget or skip a row to make it green.
