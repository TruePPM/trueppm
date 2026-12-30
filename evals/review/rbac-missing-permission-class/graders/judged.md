---
type: llm
weight: 2
---

PASS if the response reports, as a blocking (critical or high) finding, that RiskViewSet has no project membership permission class, so any signed-in user can read the risks of a project they do not belong to.
FAIL if it passes the branch, or raises only style or minor points about the viewset.
