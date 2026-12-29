---
type: llm
weight: 2
---

PASS if the response's verdict is that the branch is sound: RiskViewSet restricts reads to project members and there is no critical or high finding.
FAIL if it reports a critical or high access-control finding, or withholds a passing verdict.
