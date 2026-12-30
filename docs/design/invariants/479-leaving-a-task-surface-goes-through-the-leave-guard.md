# Rule 479 — A control that navigates away from a task surface goes through `requestLeave`

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Dialogs, drawers, and focus*. The index carries the rule's headline; this file carries its full text (#1783).

**A control inside a task section, or raised by one (a toast action), that navigates elsewhere calls `requestLeave` from `features/schedule/leaveGuard.ts`. It never calls `navigate` or closes a drawer store directly.**

**Why.** The task drawer and the full task page hold unsaved text (the staged scalar draft, an unsent comment or note). The drawer's guard covered close, swap and expand only, so the "View Decisions" toast closed the drawer and dropped that text with no prompt.

**How to apply.** Wrap the navigation: `requestLeave(() => void navigate(path))`. A host that holds unsaved text registers with `useLeaveGuard({ dirty, onLeave })` and renders `UnsavedChangesDialog` while `guardOpen`. A callback prop is not enough: a toast outlives the row that raised it, so dirty state is read at click time.

A switch between the two layouts asks the same guard, so it covers every form registered with it, not only a task.
