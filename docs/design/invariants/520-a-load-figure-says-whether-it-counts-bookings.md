# Rule 520 — A load figure says whether it counts bookings, and its marks come from `loadMarks`

> **Invariant.** Indexed from [`packages/web/CLAUDE.md`](../../../packages/web/CLAUDE.md). The index carries the rule's headline; this file carries its full text. Binding everywhere, not only on the surface that produced it.

A booking is the share saved on a project's Team tab. Some load figures count it and some
read assigned task units only (ADR-1500, decisions 13 to 16), so a reader cannot tell which
one they have unless the surface says so.

- **It counts bookings** (`/me/people-load/`, `/me/capacity-what-if/`): every cell takes its
  booking and busiest-day marks from `loadMarks(cell)` in `features/people/loadMarks.tsx`, its
  words from `loadMarkWords`, and the page renders `LoadMarkNotes`. The marks read server flags
  (`includes_booking`, `booking_only`, `busiest_day_over`); never compare a percentage to
  decide one. △ is never drawn on a cell that carries ▲.
- **It does not** (utilization, the allocation timeline, resource contention, sprint capacity,
  team utilization, My Work's load card, sprint activation warnings): show
  `BOOKINGS_NOT_COUNTED` from `features/resource/BookingsNotCounted.tsx` beside the figure, as
  visible text and not only in a help popover. A compact mark (the board card's capacity
  figure and assignee chip, the task's over-allocated chip) carries it in its tooltip and
  accessible text. A sentence the server writes (attention items, the assignment warning)
  ends with `BOOKINGS_NOT_COUNTED_HERE`. Task units are "assigned", never "booked".
- "Booked" and "booking" mean the Team tab's share. Call the sum of work and bookings "load".
- A write that changes a booking or removes a roster row calls `invalidateBookingLoad`.

Origin: #5669.
