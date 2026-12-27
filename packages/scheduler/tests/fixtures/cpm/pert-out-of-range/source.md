# Durations outside the three-point estimate (#3765)

Provenance: manual calculation. No TruePPM code, MS Project or Primavera P6 produced
these numbers. Rules used are the documented ones on the Scheduler Conventions page.

March 2026, project start Monday 2026-03-02. Dates below are days of March.
Calendar: Monday to Friday. Weekends are 7-8 and 14-15.

Every sampled duration is floored at the task's own `duration`. The CPM pass reads only
`duration`.

A: duration 10, estimate 1 / 2 / 3 (all below the duration).
B after A: duration 2, estimate 4 / 4 / 4 (above the duration; equal bounds are a constant).

CPM:

1. A, 10 days: 2-6 and 9-13.
2. B, 2 days: 16, 17. Project finish 17.

Monte Carlo: every draw for A is at most 3, so the floor makes it 10 in every run. B is 4
in every run. A is 2-13 and B is 16, 17, 18, 19. Every run finishes on 19, so P50, P80 and
P95 are all 19, whatever the seed. None can be earlier than the CPM finish.
