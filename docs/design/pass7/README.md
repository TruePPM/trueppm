# TruePPM Redesign — Pass 7 (design record)

A static render of two Claude Design canvases, "TruePPM Redesign — Pass 7A" and "Pass 7B", as of
2027-01-01. Open `index.html` in a browser. Every frame is plain HTML and CSS with no script, and
fonts load from Google Fonts. Click a frame's title to open it at full size.

Almost none of this is built yet: only part of 7B · C has shipped (#3299). The issues carry the work.

| Section | Frames | Issue(s) |
|---|---|---|
| 7A · 0 Overview | `7a/frames/Main.html` | |
| 7A · 1 Phone search | `7a/frames/S1-*` | #2104 |
| 7A · 2 Resizing onto a weekend | `7a/frames/S2-*` | #2562 |
| 7A · 3 One backlog | `7a/frames/S3-*` | #3358 |
| 7A · 4 One time log | `7a/frames/S4-*` | #3358, and #5673 for reading Jira time |
| 7A · 5 Tools moving a finish | `7a/frames/S5-*` | #5674 |
| 7B · 0 Overview | `7b/frames/Main.html` | |
| 7B · A Task statuses | `7b/frames/A*` | #3165 |
| 7B · B Team hours | `7b/frames/B*` | #2711 |
| 7B · C Governance label | `7b/frames/C*` (replaces Pass 6 · 3B) | #3299 |
| 7B · D1 Phase gates | `7b/frames/D*` | #2983 |
| 7B · D2 Resource leveling | `7b/frames/E*` | #1442 |

Every frame has a `-dark` twin in the dark theme, except the notes and the 7A overview.

## Later decisions

Everything decided on 2027-01-01 after the first version is now in the frames: who may accept a
change to a running sprint (7A · 2 and 3, 7B · D2), what a Scrum Master may change about statuses
(7B · A), and the gate review invite and gate record (7B · D1). ADR-0102, ADR-1048, ADR-1050 and
ADR-1485 carry the same decisions.

Still open:

- **7B · A (#3165):** the status-order rule is still to be added to ADR-1050.
- **7B · B (#2711):** whether the existing capacity panel, which shows planned hours per person, may sit beside the team hours card (B.Q1).
- **7B · D1 (#2983):** who receives the gate review invite. The send step isn't drawn until that is decided.
- **7B · D2 (#1442):** which kind of scope change a leveling request records.
- **7B · C (#3299):** shipped without some of this design. #5688 tracks the rest.

## Layout

- `index.html`: every frame, grouped by canvas page, as scaled previews.
- `7a/` and `7b/`: one folder per canvas, each with:
  - `frames/`: one static page per artboard.
  - `css/`: `p4-shared.css`, `p5.css` and `p6.css` are byte-identical to `../pass6/css/`. `p7.css` is that canvas's own supplement, with no new color tokens.
  - `source/`: the canvas's own files (`canvas.json` and `*.dc.html`). They reference the canvas runtime and stylesheets by canvas asset paths (`/_blob/…`), so they don't open on their own.
- `render-dc.js` re-renders a canvas with `node render-dc.js 7a/source 7a`. It is Pass 6's renderer with the extra `p7.css` link, and it points links between frames at the rendered pages.

## What wins

- For scope and acceptance, each issue's **"Design update (2027-01-01, Redesign Pass 7)"** comment, and any later maintainer comment, wins over this folder.
- Where the shipped code differs, re-check before building: the code and its ADR win.
- This folder is the record of what was designed, not a specification that tracks later changes.

The overview frames mention a "simulated persona review". That means modeled voice-of-customer personas, not user
research.
