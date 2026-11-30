# Rule 481 — Side-by-side touch pads never overlap

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text (#4966). Binding everywhere, not only on the surface that produced it.

**In a row of adjacent icon triggers, each `::before` pad's width is bounded by its share of the gap; the 44px height is kept.** Two 44px-wide pads need 44px between control centres. On the 36px compact board card the chips sit about 22px apart, so full-width pads overlapped and a tap in the overlap went to the later-painted trigger, which opened the wrong explanation. The compact row therefore uses `gap-2` with `before:!inset-x-[-4px]` on a coarse pointer: a target about 30px wide and 44px tall, above the WCAG 2.5.8 24px floor and below rule 5's 44px width. That width exception applies only where several triggers share one row that cannot afford 44px centres.

`e2e/touch-pads.spec.ts` asserts both halves: every control keeps its own centre and a 24px target, and the resolved pad spans are disjoint. Neither is visible to vitest (rule 330).
