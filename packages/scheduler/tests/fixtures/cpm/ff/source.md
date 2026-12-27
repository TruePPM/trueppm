# Finish-to-finish, lagged and zero-lag

Provenance: manual calculation. No TruePPM code, MS Project or Primavera P6 produced
these numbers. Rules used are the documented ones on the Scheduler Conventions page.

March 2026, project start Monday 2026-03-02. Dates below are days of March.
Calendar: Monday to Friday. Weekends are 7-8 and 14-15.

1. A, 5 days: 2 to 6. It finishes at the midnight closing 6.
2. B, 2 days, FF+3 from A: that midnight plus 3 calendar days closes day 9, a working day.
   B finishes on 9 and is right-aligned on it: 6 and 9.
3. C, 1 day, FF+0 from A: C only has to finish no earlier than A, so C is 6.
4. Project finish 9.

Backward: B late 6 to 9. A: its finish + 3 must reach no later than 9, so late finish 6,
late start 2. C has no successor, so late 9 to 9.

Total float: A 0, B 0, C 1 (6 to 9 is one working day). Free float: A 0 (a day's slip
moves B), C has no successor so it equals its total float, 1. B 0.
