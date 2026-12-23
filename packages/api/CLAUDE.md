# packages/api

## Workflow author guide: backend neutrality (ADR-0080 §E, #653)

Code under `src/trueppm_api/workflows/consumers/` imports the engine only through
`trueppm_api.workflows` (and `workflows.registry` to declare a definition). Never
`celery`, `dbos`, `temporalio` or `workflows.backends`: ruff `TID251` rejects those
in that directory (`consumers/ruff.toml`). Reach an engine side effect through a
domain service, as `requeue_failed_task` does.

A workflow must not assume anything the interface does not promise: an activity can
run again after it finished, a timer can fire twice, a signal can arrive late, other
runs interleave, and nothing kept in memory survives between steps.

Every registered workflow needs a scenario in
`tests/apps/workflow_engine/test_backend_neutrality.py`, which runs it on the default
backend and on `trueppm_api.workflows.testing.AdversarialBackend` (a public testing
utility) and requires the same result from both.
