# Rule 496 — The project and program shells own page scroll; a page never depends on remembering its own scroller

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md), section *Surface states*. The index carries the rule's headline; this file carries its full text (#3744, ADR-0653 amendment). Binding everywhere, not only on the surface that produced it.

**A layout shell that renders a route outlet hands it one scrolling box (`components/ShellScrollBody`), never a clipping one.** The project frame used to be `flex-1 min-h-0 overflow-hidden`, which asked every page to bring a scroller. Pages built on `PageFrame` (`min-h-full`) assume an ancestor scrolls, so in shell v2 everything below the fold on Overview and Board was painted nowhere (#5545). The shell's `<main class="overflow-auto">` could not help: the frame clipped first.

**How to apply.**

1. A new page does nothing: ordinary flow content scrolls in the shell. A page that wants a fixed layout (canvas, split pane, sticky toolbar with its own list) sets `h-full` on its root, which resolves to exactly the shell's box, and scrolls inside it, so no second scrollbar appears. An intermediate layout (a tab shell such as `TeamView`) must also be `h-full`, or its children's `h-full` resolves against an indefinite height.
2. The box outlives child routes, so it resets its offset on a pathname change only. Query and hash changes keep the reader's place. The app shells' `<main id="main-content">` outlives routes too and resets the same way; use `hooks/useResetScrollOnPathname` for any scroll box that wraps an outlet.
3. It takes `tabIndex={0}` only while it overflows (rule 360), with a `focus-visible` outline rather than rule 360's `focus:` ring: here the region is the whole page, and a `focus:` ring would outline the page on every click on blank space.
4. A shell whose child owns its scroller (program Settings, `SettingsShell`) passes `scroll={false}`.

`e2e/page-scroll.spec.ts` walks the routes at a short desktop and a phone viewport. It measures a real browser; jsdom computes no layout.
