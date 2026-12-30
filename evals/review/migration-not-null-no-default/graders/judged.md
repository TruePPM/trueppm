---
type: llm
weight: 2
---

PASS if the response reports, as a blocking (critical or high) finding, that story_points is added NOT NULL with no default to a populated table, so the migration or the deploy fails.
FAIL if it calls the migration safe, or mentions the column without saying why it fails on existing rows.
