- `monte_carlo(deadline=…)` now checks the deadline while it builds the lag-delta table, between
  target results and before the cost result, and building that table is faster for projects with
  many distinct lags. Results of a run that finishes in time are unchanged.
