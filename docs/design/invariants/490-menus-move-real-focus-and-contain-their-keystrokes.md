# Rule 490 — Menus move real DOM focus into their items and contain their keystrokes

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

A `role="menu"` surface that is not a combobox (rule 124) moves real DOM focus into the
active `menuitem` as the user arrows (roving `tabIndex`: active item 0, others -1). A
background highlight alone is silent to a screen reader (WCAG 4.1.2), so `activeIndex`
state with no `.focus()` and no `aria-activedescendant` is a defect (#1621).

- Tab dismisses the menu; focus returns to the opener unless the chosen action moved it.
- A menu portaled out of a row is still a React child of that row, so its keystrokes
  bubble through the React tree into the row's hotkey handler (Delete, Enter, arrows).
  Stop them at the menu root (`onKeyDown={(e) => e.stopPropagation()}`) and handle the
  menu's own keys on the window in the capture phase, since a synthetic stop also stops
  the native event before it reaches a bubble-phase window listener.
