# Start-to-finish, zero lag and a two-day lag

Provenance: manual calculation. No TruePPM code, MS Project or Primavera P6 produced
these numbers. Rules used are the documented ones on the Scheduler Conventions page.

March 2026, project start Monday 2026-03-02. Dates below are days of March.
Calendar: Monday to Friday. Weekends are 7-8 and 14-15.

1. P, 2 days: 2, 3.
2. A after P (FS), 3 days: 4, 5, 6.
3. B, 2 days, SF+0 from A: B's last day is the working day before A starts, which is 3.
   B is 2 to 3.
4. C, 2 days, SF+2 from A: a positive lag counts from A's start itself, the midnight
   opening 4. Plus 2 calendar days is the midnight opening 6, which closes day 5.
   C finishes on 5: 4 to 5.
5. Project finish 6.

Backward: A and P are the chain that reaches the finish: A late 4 to 6, P late 2 to 3.
B and C have no successor, so both may finish on 6: B late 5 to 6, C late 5 to 6.

Total float: P 0, A 0. B: 2 to 5 is 3, 4, 5, so 3. C: 4 to 5 is 1.
Free float: B and C have no successor, so it equals total float. A 0: starting A on 5
would push B's finish to 4. P 0.
