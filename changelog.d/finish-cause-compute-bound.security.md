- The recompute schedule what-if and the finish causes on the baseline variance and sprint
  commitment-status reads now share the server's bound on concurrent schedule computation
  (`CPM_ON_READ_MAX_CONCURRENT`). When every slot is in use the what-if answers `503` with
  `Retry-After`, and the two reads return their rows with `causes_unavailable: true`.
- The critical-path work done while a project's network is built, for accepted dependencies
  from other projects, counts against the same bound on the schedule derivation, the driving
  chain, the Monte Carlo what-if and the bug-report export.
