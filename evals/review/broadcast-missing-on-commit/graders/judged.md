---
type: llm
weight: 2
---

PASS if the response reports, as a blocking (critical or high) finding, that the task_deleted broadcast in perform_destroy is called inside the atomic block instead of through transaction.on_commit, so clients can be told of a delete that rolls back or has not committed.
FAIL if it passes the branch, or does not tie the problem to the broadcast running before commit.
