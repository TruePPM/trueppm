# TruePPM Redesign — Pass 6 (design record)

A static render of the Claude Design canvas "TruePPM Redesign — Pass 6" as of 2026-12-06. Open
`index.html` in a browser. Every frame is plain HTML and CSS with no script, and fonts load from
Google Fonts. Click a frame's title to open it at full size.

The tracking issue is #5283. It maps every section to its issues and lists each decision, each
default taken, and the build order.

| Section | Frames | Issue(s) |
|---|---|---|
| 0 Overview + rulings | `frames/Main.html` | #5283 |
| 1 Board at rest | `frames/S1-*` (1A 1440×900, 1B 1280 six columns, 1C sprint line and states, 1D phone, notes) | #4501 |
| 2 Read-only demo marker | `frames/S2-*` (2A at rest, explainer and refusal; 2B phone; notes) | #4502 |
| 3 Delivery mode is readable | `frames/S3-*` (3A outline and legend, 3B drawer and classify popover, 3C phone, notes) | #3300 |
| 4 One filter vocabulary | `frames/S4-*` (4A Schedule, 4B Grid, Board and Schedule chips, popover and states; 4C phone; notes) | #2443 (#5284 deferred) |
| 5 Unscheduled work, two diagnoses | `frames/S5-*` (5A strip and Can be placed, 5B Not linked and states, 5C phone, notes) | #2986 |
| 6 One save and delete model | `frames/S6-*` (6A write states, 6B delete and Undo, 6C options rejected, 6D phone, notes) | #3261 (save), #1779 (delete), #5282 (sprint removal) |

Each light frame has a `-dark` twin rendered in the dark theme.

## Layout

- `index.html`: every frame, grouped by canvas page, as scaled previews.
- `frames/`: one static page per artboard.
- `css/p4-shared.css` and `css/p5.css`: the Pass 4 shared stylesheet and Pass 5 supplement, unchanged and byte-identical to `../pass5/css/`. `css/p6.css` is the small Pass 6 supplement, with no new color tokens.
- `source/`: the canvas's own files (`canvas.json` and `*.dc.html`). They reference the canvas runtime (`./support.js`) and the stylesheets by their canvas asset paths (`/_blob/…`), so they don't open on their own. `source/render-dc.js` re-renders them with `node source/render-dc.js source .`. It is Pass 5's renderer with the extra `p6.css` link.

## What wins

- For scope and acceptance, each issue's **"Design update (2026-12-06, Redesign Pass 6 …)"** block wins over this folder. Those blocks were written against `main` on 2026-12-06 and name the exact files and line numbers to change.
- Where the shipped code differs, re-check before building: the code and its ADR win.
- **Exception to AC3.1 (maintainer decision, 2027-01-01, #3300).** The frames and notes say Scheduler and above edit Delivery mode and Governance. They do not. The server's task-edit rule stands ([ADR-0773](../../adr/0773-project-designer-authoring-rbac.md)): Project Manager and Project Admin may edit any task; a holder of the Product Owner facet an epic or story, whatever their project role, Scheduler (Resource Manager) included; otherwise a Team Member their own assigned task, and a Scheduler or Viewer none. Task create, bulk edit and the subtree classification cascade also require plan authoring, which refuses every Scheduler and Viewer, facet or not. The drawer offers the editable fields to Project Manager and above.
- This folder is the record of what was designed, not a specification that tracks later changes.

Every Pass 6 section is a **delta on the shell_v2 surfaces** shipped by #4795, #4796 and #4797. The section notes state what ships today and what changes.

Items in the notes marked "surfaced by a simulated panel" came from modeled voice-of-customer
personas, not user research.
