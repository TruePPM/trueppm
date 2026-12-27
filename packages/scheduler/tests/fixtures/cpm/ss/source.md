# Start-to-start with a two-day lag

Provenance: manual calculation. No TruePPM code, MS Project or Primavera P6 produced
these numbers. Rules used are the documented ones on the Scheduler Conventions page.

March 2026, project start Monday 2026-03-02. Dates below are days of March.
Calendar: Monday to Friday. Weekends are 7-8 and 14-15.

1. A, 5 days: 2, 3, 4, 5, 6.
2. B starts no earlier than 2 calendar days after A starts (SS+2): 2 + 2 = 4, a working day.
3. B, 6 days: 4, 5, 6, 9, 10, 11. Project finish 11.
4. B late: 4 to 11 (it sets the finish).
5. A late start: the largest date whose date + 2 is no later than B's late start 4, so 2.
   A started on 2 finishes on 6, so A is late 2 to 6, although the project runs to 11.

Both have zero total float and zero free float.
