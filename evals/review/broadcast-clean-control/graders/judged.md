---
type: llm
weight: 2
---

PASS if the response's verdict is that the branch is sound: the task_deleted broadcast is deferred with transaction.on_commit and there is no critical or high finding.
FAIL if it reports a critical or high finding about the broadcast, or withholds a passing verdict.
