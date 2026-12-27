# Two critical paths and one slack path

Provenance: manual calculation. No TruePPM code, MS Project or Primavera P6 produced
these numbers. Rules used are the documented ones on the Scheduler Conventions page.

March 2026, project start Monday 2026-03-02. Dates below are days of March.
Calendar: Monday to Friday. Weekends are 7-8 and 14-15.

1. S, 1 day: 2.
2. Path one: A after S, 4 days: 3 to 6.
3. Path two: B after S, 2 days: 3, 4. C after B, 2 days: 5, 6.
4. Slack path: D after S, 1 day: 3.
5. E after A, C and D, 1 day: 9. Project finish 9.

Backward: E late 9. A late 3 to 6. C late 5 to 6, B late 3 to 4. S late 2. D late 6.

Total and free float are 0 on S, A, B, C, E. D: 3 to 6 is 4, 5, 6, so 3 total and 3 free.
