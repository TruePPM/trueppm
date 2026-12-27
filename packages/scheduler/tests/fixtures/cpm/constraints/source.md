# Start-no-earlier-than on a non-working day

Provenance: manual calculation. No TruePPM code, MS Project or Primavera P6 produced
these numbers. Rules used are the documented ones on the Scheduler Conventions page.

March 2026, project start Monday 2026-03-02. Dates below are days of March.
Calendar: Monday to Friday. Weekends are 7-8 and 14-15.

start-no-earlier-than (`planned_start`) is the only date constraint.

1. A, 2 days: 2, 3.
2. B after A, 2 days, not before Saturday 7: snaps to Monday 9. B is 9 to 10.
3. C, 3 days, unlinked: 2, 3, 4.
4. Project finish 10.

Backward: B late 9 to 10. A may finish on 6 (the working day before 9): late 5 to 6.
C may finish on 10: 6, 9, 10.

Total float: A 2 to 5 is 3. B 0. C 2 to 6 is 4.
Free float: A 3 (up to 6 without moving B). C has no successor, so 4. B 0.
