# ADR-1574: FF and SF links across two calendars — the predecessor's calendar reads the anchor, the successor's places the finish

## Status

Accepted (2026-12-16, #4639). The maintainer decided points 1, 2 and the positive-lag
rule of point 3 on 2026-12-16 and confirmed the zero-lag and lead rule the same day: a
zero-lag cross-calendar FF/SF link reaches the anchor in working time on the successor's
calendar, and a lead counts back from there on the successor's calendar.

## Context

Per-task calendars ([ADR-0120](0120-cross-project-dependencies-within-program.md) D3)
let two linked tasks keep different working weeks. For FS and SS links the rule was
already stated: the link's lag is consumed on the successor's calendar and the bound
snaps forward to the successor's next working day. For FF and SF links nothing said
which calendar reads the link's anchor and which places the successor's finish.

The two engines and the independent CPM reference
(`packages/scheduler/tests/oracle/reference_cpm.py`) did not agree. The reference
refused the shape, and its generator rewrote every cross-calendar FF/SF link into
FS/SS, so the whole input class was compared against nothing. The Python engine
read the anchor on the predecessor's calendar and then snapped it *forward* on the
successor's calendar at every lag, which finished a Monday-to-Friday successor of a
seven-day task that ends on Saturday on the following Monday. Its late dates
inverted on the predecessor's calendar only, so that seven-day predecessor, driving
its successor, reported a late finish before its early finish.

The example in #4639: `T0` (project calendar) starts on Monday 01-12 and is linked
`-SF+0->` to `T2`, on a Monday-to-Friday calendar that does not work Thursday 01-08
or Friday 01-09. The engine finished `T2` on 01-12; reading the anchor on `T0`'s
calendar and placing the finish on `T2`'s gives 01-07.

## Decision

1. **The predecessor's calendar measures the anchor.** The link constrains a
   predecessor event, a start or a finish, so that event is read in the predecessor's
   working time: a non-working `actual_finish` is the close of its last working day
   before it, a non-working `actual_start` the opening of the next working day
   (#4631, #4702). An FF out of work measures from the predecessor's finish; an SF
   from the close of the predecessor's last working day before its start (#4145); an
   FF out of a milestone from the milestone's instant itself, which no calendar moves
   (#4273).
2. **The successor's calendar places the finish**, the same calendar FS and SS
   already snap on.
3. **Lag counts calendar days** ([#2534](https://gitlab.com/trueppm/trueppm/-/issues/2534)):
   - A **positive lag** is added to the anchor date and the result snaps forward to
     the successor's next working day, as it does on one calendar.
   - With **no lag** there is no date arithmetic to snap: the successor's finish only
     has to reach the anchor in working time on its own week, which the close of its
     last working day at or before the anchor day does. The close of Friday and the
     close of Saturday are one working-time position on a Monday-to-Friday week, so
     that successor of a Saturday finish finishes on Friday. This is what gives the
     example's 01-07: the anchor is the close of Friday 01-09 on `T0`'s week, and the
     close of Wednesday 01-07 is that position on `T2`'s.
   - A **lead** counts back from that zero-lag finish and snaps forward, so the
     finish stays monotone in the lag.
   When both tasks share a calendar the anchor is already one of its working days and
   every reading above is the one the engine has always used; only links across two
   calendars move.
4. **Late dates, total float, free float, the driving-edge test and the derivation
   explanations invert the same rule.** A predecessor's latest finish (FF) or start
   (SF) is the latest one whose anchor the successor's calendar still reads at or
   before the successor's late finish, then snapped onto the predecessor's own
   calendar. A link into a milestone is unchanged: the milestone takes its proposed
   instant unsnapped, so no second calendar reads it.
5. **The progress rules are unchanged.** Completed work is pinned at its actuals
   ([ADR-0136](0136-completed-task-full-duration-span.md)), started work's SS/SF
   links measure from its recorded start and its remaining work from the data date
   ([ADR-0132](0132-data-date-aware-progress-forecasting.md)); this decision only says
   which calendar reads the resulting anchor and which places the finish.
6. **The Rust/WASM engine is not changed.** It retires after the 0.5 tag and takes no
   new semantics ([ADR-1573](1573-retire-the-rust-wasm-engine-one-full-engine-one-advisory-preview.md)).
   Where it now disagrees, the disagreement is a reviewed known-divergence entry:
   `driving_edge_cross_calendar_ff` in `tests/conformance.rs` and two oracle-corpus
   networks in `tests/oracle_conformance.rs`, each pinned to #4639.

## Consequences

- The reference models the rule and no longer refuses the shape; the oracle
  generators draw FF/SF links across calendars like any other link, so the Python
  engine is compared date for date, float included, on per-task calendars with
  exceptions, progress and milestones.
- Schedules with a cross-calendar FF/SF link at zero lag or a lead can finish that
  successor earlier than 0.4 did, and the predecessor's float can rise. The result
  stability stamp and the conformance snapshot were regenerated deliberately.
- Whether MS Project or Primavera P6 place the zero-lag finish the same way is not
  verified; the scheduler conventions page says so.
