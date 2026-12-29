# Behavioral evals

Planted-defect fixtures that score the gate skills with `claude plugin eval`, with and
without the skill loaded. Nothing under here is TruePPM code: each defect lives in a heredoc
inside a `scaffold.sh` and is deliberate. Do not "fix" one.

How to run, what it costs, and where results are recorded: `docs/harness/evals.md`.
Lint for free with `make check-evals`; run (paid) with `make eval EVALS_CONFIRM=1`.
