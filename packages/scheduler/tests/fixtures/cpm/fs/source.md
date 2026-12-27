# Finish-to-start diamond

Provenance: manual calculation. No TruePPM code, MS Project or Primavera P6 produced
these numbers. Rules used are the documented ones on the Scheduler Conventions page.

March 2026, project start Monday 2026-03-02. Dates below are days of March.
Calendar: Monday to Friday. Weekends are 7-8 and 14-15.

Forward pass (an FS successor starts on the working day after the predecessor finishes):

1. A, 3 days: 2, 3, 4.
2. B after A, 4 days: 5, 6, 9, 10.
3. C after A, 2 days: 5, 6.
4. D after B and C, 1 day: later of 10 and 6 is 10, so D is 11. Project finish 11.

Backward pass:

1. D: late 11 to 11.
2. B: must finish by 10. Late 5 to 10.
3. C: must finish by 10. Late 9 to 10.
4. A: earliest of B's late start (5) and C's late start (9) is 5, so late finish 4, late start 2.

Total float (working days from early start to late start): A 0, B 0, D 0. C: 5 to 9 is
6 and 9, so 2.

Free float: C can finish on 10 without moving D, so 2. The others are 0.
