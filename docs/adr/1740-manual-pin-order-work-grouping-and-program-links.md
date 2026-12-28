# ADR-1740: Manual pin order, grouping on the Work page, and program links a person can open

## Status

Accepted (2026-12-28). Extends ADR-0627 (user pins) and ADR-0070 (program membership).

## Context

Three issues ask for one thing: let a person arrange and group the projects they work in,
and do not send them to a page that refuses them.

- **#2663.** A pin has no position. The list is `-pinned_at`, so the only way to put a
  project first is to unpin and re-pin everything above it. ADR-0627 §4.1 deferred this.
- **#3893.** An outside assessment saw "a flat project list, no favorites or grouping, and
  only two levels". Checked against `main`:

  | Surface | Pin control | Grouping |
  |---|---|---|
  | v1 rail browse tree | yes | by program |
  | `/programs` cards, Ungrouped projects | yes | pinned first, sort |
  | Program → Projects, project Overview, ⌘K | yes | not applicable |
  | v2 **Work** page (the 0.5 project list) | **no** | by program only |

  So the gap is the v2 Work page.
- **#558.** Project membership does not reach the program (ADR-0070), so a surface that
  prints a project's program can link to a page that refuses the reader. The project-list
  meta line the issue names is gone, and #3469 fixed the header and the v1 rail. Still wrong:
  - the demo strip on a project linked "Manage demo data" to the program for everybody;
  - the header, the v1 browse tree and the Work page linked a WORKSPACE program (ADR-1434)
    to a non-member, whose rollup and project list are refused;
  - the Work page **left out** every project whose program the reader is not in.

**P3M layer:** Programs and Projects / Operations. **Repo:** OSS.

## Decision

### 1. Pin order is a server-computed rank

`UserPin.position` is a nullable integer. `POST /api/v1/me/pinned/reorder/` takes a pin
`id` and exactly one of `before_id`, `after_id`, `to_end: true`. The server locks the
caller's pins, computes the order and returns the whole list. The client never sends a
number, so two tabs cannot interleave (the ADR-0217 shape).

- **Null sorts after every explicit position, then by `-pinned_at`.** Nobody's list moves
  until they move it, and there is no data migration. The first move ranks the whole list;
  a pin added later is null and lands at the end, so an arranged list stays as arranged.
- **Ids are the pinned project's or program's own id**, which the list already carries. The
  pin's row id stays private to the server.
- **Someone else's pin and an unknown id give the same 404.** The endpoint cannot answer
  "did anyone pin this" (ADR-0627 §D5). An anchor the caller has not pinned is a 400.
- **Not `reorder_by_anchor`.** That helper bumps `server_version`, which a pin does not have,
  and it takes its order from the locking query. PostgreSQL sorts before it waits for a
  lock, so a request that waited can read fresh ranks in a stale order. This one sorts
  after the lock.
- The list is capped at `TRUEPPM_MAX_USER_PINS` (100), so returning it whole is cheap.
- **Pins list only what you can open.** A project follows the rule its detail endpoint uses;
  a program needs membership (§4). A pin left out keeps its row and its rank, so it returns
  to its place with access. Reorder ranks every stored pin: the moved one lands directly
  beside its anchor, so the listed order is the one asked for, and `position` skips the
  number of a pin that is not listed.

Manual order earns its migration over filter-only: ⌘K already finds a pin by name. The gap
is a stable place for the few items used every day, which a filter cannot give. Jump keys
would build on this order and are not part of it.

**The four open questions in #2663:**

1. *Does it override programs-before-projects?* **Yes in v2**: one flat list, which v2
   already showed. "First" has to mean first. **The v1 rail keeps its two bands** and
   follows the order inside each. It is being replaced (#4758) and gets no arrange control.
2. *Where else does it apply?* Everywhere that shows the pin list itself: the v2 rail, the
   Work page and flyout, and the ⌘K pinned strip. **Not** the `/programs` grid, whose
   pinned group keeps the chosen sort (ADR-0627 §D14).
3. *Pins the loaded project page did not return?* They reorder like any other. The endpoint
   and the control use the pin list only.
4. *`pinnedMobileViews`?* Stays on the device. It orders views, not projects.

### 2. Arranging happens on the Work page, with two buttons

**Lens (OOUX):** object `Pin`; the Work page arranges it, the rail reads it.

- The Pinned section heading gets an **Arrange** toggle when there are two or more pins.
  The rail's Pinned heading links to it. One place to arrange serves phone, 1024px and
  desktop; the rail is 64px wide or absent on two of the three.
- While arranging, each row is its name plus **Move up** and **Move down**, 44px each.
  Buttons work for touch, mouse, keyboard and switch access alike. **There is no drag.** It
  would add a second path to the same result, and the buttons are required either way
  (WCAG 2.1.1, 2.5.7).
- Focus stays on the button that was pressed as the row moves. The button at an end is
  `aria-disabled`, not `disabled`, so focus is not lost there.
- A polite live region says "Atlas moved to position 2 of 5", or "Atlas is already first".
- The change shows at once. On failure the old order returns with an error toast.
  Offline, the buttons explain themselves and do nothing (ADR-0627 §D3).
- The rail shows seven pins, so the arrange view says so when there are more.

### 3. The Work page groups by program, status or pinned

A **Group by** select, remembered per browser, default **Program** (the tree as it was).

- **Status** uses the server's `health_band` from `GET /projects/health-summary/`, worst
  first, then "Not computable", "Draft" and "No status". The client does not derive a band. A
  group does not say how many projects it holds: this list spans programs, and ADR-1464
  section 5 leaves counts per band across programs to Enterprise.
- **Pinned** lists what is not pinned under "Everything else", below the Pinned section. A
  row pinned from there stays put until the next visit (ADR-0627 §D14).
- In both, a row prints its program, and has a pin control when the reader's `my_role` is
  not null. Pinning needs membership, so a WORKSPACE project the reader is not in (ADR-1434)
  opens but shows no pin. Every pin control follows this rule. The program tree has no pin
  control: a button is not a valid child of an ARIA tree, and flattening the tree would
  lose arrow-key navigation.
- Search filters each group and keeps its order. Arranging is off while searching: "up one"
  has no honest meaning in part of a list.

### 4. A project row says whether its program can be opened

`GET /projects/` and `GET /projects/{id}/` gain:

- `can_open_program`: the caller holds a live membership on the program. It is membership,
  not "the record is readable", because everything under a WORKSPACE program's pages refuses
  a non-member.
- `program_name`: withheld when the caller sees the project only through WORKSPACE
  visibility and could not see the program (ADR-1434 §4).

This is #558's option (a). A program name with `can_open_program: false` is plain text,
as is a program row whose own `my_role` is null. The demo strip, the header, the v1 browse
tree, the `/programs` cards and the settings "Program" tabs follow the same rule. A picker
or palette, where a row exists only to be opened, leaves the program out instead.
A project whose program is not in the reader's list now shows under that program's name.
**Option (b)**, a read-only grant on the program for project members, is **not** taken. On
2026-12-28 the maintainer decided that plain text is the answer to #558 and that read
access to the parent program is not widened.

### 5. Two levels is a position, not a gap

Program → project stays the hierarchy, and nothing in the data model changes. A program is
what one manager runs, and the schedule, rollup and backlog all resolve at that level. A
level **above** programs exists to govern several of them, which is portfolio management and
Enterprise (Two-Repo Rule). A level **between** them would need a rule for
calendars, methodology and roles at every step, for a need no user has reported. ("Split
into sub-programs", ADR-0156, makes separate programs side by side, not a nested level.) Inside a
project, phases already nest to any depth.

## Alternatives Considered

| Option | Pros | Cons |
|---|---|---|
| Filter box in the pinned group | No schema change | ⌘K already does it; gives no stable order |
| Client sends `PATCH position` | Small endpoint | Two tabs overwrite each other; the shape ADR-0217 retired |
| Drag and drop plus buttons | Familiar on desktop | Two paths to maintain; the buttons are needed anyway |
| Arrange inside the rail | Edit where you look | No rail on a phone, 64px at laptop width, seven rows only |
| Client infers access from `GET /programs/` | No API change | Wrong past the page limit and for WORKSPACE programs |
| #558 option (b) | Context for every project member | Widens read access; declined by the maintainer (2026-12-28) |

## Consequences

- A person can put any pin first, and it stays there on every device.
- Unpinning drops the position, so **Undo** after an unpin puts the item at the end of an
  arranged list.
- Every project row costs one more `EXISTS` probe on an indexed membership lookup.
- A project missing from that summary reads
  "No status".

## Implementation Notes

- P3M layer: Programs and Projects / Operations
- Affected packages: api, web
- Migration required: yes (`profiles.0015`, one nullable column)
- API changes: `POST /me/pinned/reorder/`; `position` on `GET /me/pinned/`; `program_name`
  and `can_open_program` on project payloads. All additive.
- OSS or Enterprise: OSS
- AI readiness: the order and both project fields are server facts any API client can read.
  No tool is added. The order is a personal preference and carries no scheduling meaning.

### Durable Execution

1. Broker-down behavior: N/A, no async work; the write is one synchronous transaction.
2. Drain task: N/A.
3. Orphan window: N/A.
4. Service layer: `profiles/pin_order.py::reorder_pin`.
5. API response on best-effort dispatch: N/A, synchronous 200 with the list.
6. Outbox cleanup: N/A.
7. Idempotency: `Idempotency-Key` honored; a repeated `before_id` or `after_id` move is a no-op.
8. Dead-letter / failure handling: N/A.

### On Acceptance

- [x] Open issues naming this ADR re-read against the settled decision: 0 found (new ADR).
- [x] Issues rewritten: 0.
