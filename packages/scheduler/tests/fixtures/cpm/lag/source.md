# Calendar-day lag across a weekend and a holiday

Provenance: manual calculation. No TruePPM code, MS Project or Primavera P6 produced
these numbers. Rules used are the documented ones on the Scheduler Conventions page.

March 2026, project start Monday 2026-03-02. Dates below are days of March.
Calendar: Monday to Friday. Weekends are 7-8 and 14-15.

Tuesday 10 is a holiday.

A lag counts calendar days from the midnight closing the predecessor's last day, then
snaps forward to a working day.

1. A, 5 days: 2 to 6. Its finish anchor is midnight opening 7.
2. B, FS+2: 7 + 2 = 9, a working day. B is 9. The weekend absorbed the lag.
3. C, FS+3: 7 + 3 = 10, a holiday, snaps to 11. C is 11.
4. D, 2 days, FS-1 (a lead): 7 - 1 = 6, a working day. D is 6 and 9.
5. Project finish 11.

Backward: B late 11. C late 11. D, 2 days ending 11: 9 and 11 (10 is a holiday).
A: finishing on 6 gives C 11 (on time); finishing on 9 would give C 13. Late 2 to 6.

Total float: A 0, C 0. B: 9 to 11 is one working day, so 1. D: 6 to 9 is 1.
Free float: B and D have no successor, so 1 each. A 0.
