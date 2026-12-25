- The `input_hash` in an answer's `_provenance` stamp no longer covers velocity inputs or story
  points, which the critical-path pass does not compute from. The same schedule's hash therefore
  differs from the one an earlier release reported.
- An agent token is served `input_hash` only when it can read what the hash covers: the schedule
  what-if leaves it out without Dependencies read, and the driving chain without Schedule read.
