- `monte_carlo(deadline=…)` now checks the deadline while it builds the lag-delta table, between
  target results and before the cost result, and building that table no longer slows down
  quadratically with the number of distinct lag and calendar combinations. Results of a run that
  finishes in time are unchanged.
