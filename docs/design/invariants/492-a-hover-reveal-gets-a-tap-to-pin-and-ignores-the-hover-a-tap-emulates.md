# Rule 492 — A hover reveal gets a tap-to-pin, and ignores the hover a tap emulates

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text (#4966). Binding everywhere, not only on the surface that produced it.

**A hover-only reveal gets a touch equivalent: a tap pins it, a second tap or a tap outside clears it, and a tap on another item re-pins it, with the same visual treatment as hover.**

A tap also emulates `mouseenter` and `focus` on the DOM element, with no matching `mouseleave`. If those count as hover, the reveal stays lit after the pin is cleared. While the last input was a finger, treat hover reports as "nothing hovered" and let the pin alone drive the reveal; mouse movement or a key press restores hover. A drag, pan or pinch is not a tap.

Reference: `features/schedule/useTapPin.ts` and the engine's `task-tap` event (#481).
