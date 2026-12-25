- The task-run reads now follow the Monte Carlo run-attribution setting: on a simulation run,
  `initiated_by_username` is `null` unless the caller is inside the configured audience or
  started the run. Other task types are unchanged.
