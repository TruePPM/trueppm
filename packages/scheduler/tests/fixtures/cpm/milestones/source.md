# Zero-duration milestones take no working day (#4079)

Provenance: manual calculation. No TruePPM code, MS Project or Primavera P6 produced
these numbers. Rules used are the documented ones on the Scheduler Conventions page.

March 2026, project start Monday 2026-03-02. Dates below are days of March.
Calendar: Monday to Friday. Weekends are 7-8 and 14-15.

A work-driven milestone sits at the end of its driver's finish day. A lag that places it
after a weekend shows it at the start of the next working day.

Forward:

1. A, 3 days: 2, 3, 4.
2. M1 after A: end of 4.
3. B after M1, 2 days: starts 5, not 6. B is 5 to 6.
4. M3, FS+3 from A: midnight opening 5, plus 3, is midnight opening Sunday 8. Shown at the
   start of 9.
5. C, 5 days: 2 to 6. M2 after C: end of 6. D after M2, 3 days: 9, 10, 11.
6. Project finish 11.

Backward:

1. D late 9 to 11. M2 end of 6. C late 2 to 6.
2. B late 10 to 11.
3. M1 may move to the end of 9, the day before B's late start.
4. M3 is at the start of a day. The project ends at the end of 11, so M3 may slip to the
   start of 11; one more day would move the shown finish. Late 11.
5. A must satisfy M1 (finish by 9) and M3 (finish + 3 no later than the midnight opening 11:
   finishing on 6 gives midnight opening 10; finishing on 9 gives 13). Late finish 6, late
   start 4.

Total float: A 2 to 4 is 2. M1 4 to 9 is 5, 6, 9, so 3. B 5 to 10 is 6, 9, 10, so 3.
M3 9 to 11 is 2. C, M2, D are 0.
Free float: A 0 (any slip moves M1). M1 0 (any slip moves B). B and M3 have no successor,
so 3 and 2. C, M2, D 0.
