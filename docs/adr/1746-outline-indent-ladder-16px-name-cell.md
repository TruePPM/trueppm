# ADR-1746: The outline indent ladder stays 16px on the name cell, with stronger depth guides

## Status

Proposed (accepted on merge of this change unless the maintainer objects).

## Context

The designer audit (findings S2-1 and Q5, #3262) reported that a two-level plan reads as
unindented. The `design_handoff_trueppm_v4` package draws 18px per level and moves the whole
leading cluster: grip, caret, nudges, WBS number, glyph and name. The Schedule ships 16px
(`WBS_INDENT`) and moves only the task-name cell. No ADR fixed either number.

The shipped geometry has reasons, and each was argued on its own evidence:

- The WBS number has its own column and is not padded per level (#3055). The string already
  steps about 7px per segment, and a second padding ladder would compound it and truncate
  deep numbers.
- The indent and outdent nudges have their own lane, left of the WBS column (#3026). Inside
  that cell, hiding the column deleted both controls from every row.

So at depth 1 the drawn step is 16px of name text plus one depth guide, and the guide was
`bg-neutral-border/60`: between 1.07:1 and 1.21:1 against the row behind it.

## Decision

Keep 16px and the name-cell-only ladder. Strengthen the channel that is already there.

- Depth guides are `bg-neutral-text-disabled/80`, 1px.
- The phase band edge is `bg-brand-primary/80`, 2px, up from `/70`, so the whole containment
  line clears the same figure.
- The target is 3:1, WCAG 1.4.11's non-text figure. The criterion does not require it of a
  redundant mark (`aria-level`, the WBS number and the fold count carry the same fact); it is
  adopted because the line is the only drawn depth cue.

| Mark, range over the row backgrounds | Light before | Light after | Dark before | Dark after |
|---|---|---|---|---|
| Depth guide | 1.07 to 1.17 | 3.34 to 3.70 | 1.07 to 1.21 | 3.14 to 3.75 |
| Phase band edge | 2.89 to 3.15 | 3.47 to 3.85 | 3.46 to 4.03 | 4.04 to 4.84 |

The row backgrounds measured are resting, phase wash, selected, hovered and hovered phase.
Rows dimmed by the dependency-chain or filter treatment are faded on purpose and are not
covered. `RowContainmentContrast.test.tsx` pins the ratios, and
`e2e/schedule-row-chrome.spec.ts` checks in a browser that the phase edge and its children's
guides draw as one line.

`--input-border` was the other candidate for the guide. It reaches only 2.91:1 on a hovered
phase row in dark, so it does not meet the target.

## Alternative rejected: conform to 18px

Moving to 18px means putting the WBS number and the nudges back inside the indenting cell.
That reopens the truncation risk of #3055 and the coupling of #3026, to gain 2px per level.

## Consequences

- The divergence from the handoff is recorded in
  `docs/design/handoff/2026-08-v4-beta1-review/README.md`.
- `WBS_INDENT` is unchanged, so the guides, the drop indicator and the insert control keep
  their positions.
- Guides are more prominent on deep plans, where several run side by side.
- If users still report that nesting is hard to see, the step width is the next thing to
  revisit, and this record is where to start.
