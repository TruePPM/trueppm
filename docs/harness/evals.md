# Behavioral evals for the gate skills (#4876)

The `## Gates` ledger records how many findings a gate produced, not whether it would
catch a defect. This suite plants a known defect in a throwaway repository, runs the gate
on it with `claude plugin eval`, and scores whether the defect was found, with the gate
loaded and without it. Ported from `macrodream/blueprint` (`evals/`).

## Cases

| Gate | Planted defect | Negative control |
|---|---|---|
| `rbac-check` | `review/rbac-missing-permission-class`: a viewset with no `permission_classes` | `review/rbac-clean-control` |
| `broadcast-check` | `review/broadcast-missing-on-commit`: a broadcast sent inside the transaction | `review/broadcast-clean-control` |
| `migration-check` | `review/migration-not-null-no-default`: `NOT NULL`, no default, populated table | `review/migration-clean-control` |
| `completeness-check` | `completeness/instance-fixed-class-missed`: serializer fixed, CSV export not | `completeness/completeness-clean-control` |

The controls matter: without them a gate that flags everything scores 100%.

## Running

| Command | Cost | What it does |
|---|---|---|
| `make check-evals` | free | Lints every case and builds every fixture. Also `harness:evals-lint` in `lint:repo-static` |
| `make eval EVALS_CONFIRM=1` | paid | Runs the suite. Refuses without the variable. No CI job runs it |

`make eval` assembles a plugin from `.claude/agents`, `.claude/skills` and `evals/`
(`scripts/eval-plugin-dir.sh`), so it measures the working tree's gates. It writes its
results and `report.html` to `evals/results/<timestamp>/` (gitignored) and passes
`--no-publish`, so the report is not published to claude.ai. Narrow a run with
`EVAL_ARGS="--case migration-not-null-no-default --runs 1"`.

Defaults, each overridable: `EVALS_MODEL=claude-sonnet-5-5`,
`EVALS_JUDGE_MODEL=claude-opus-5-5` (model ids copied from blueprint's pins),
`EVALS_MAX_COST_USD=30`, `EVALS_THRESHOLD=0.8`.

## Cost

The one full run here (2026-12-29: 8 cases, 3 runs, 2 arms, 48 agent runs plus judge
calls) cost USD 4.77, and the one-case trial cost USD 0.13. A run stopped by the cost
ceiling is partial. The result file's `costUsd` is the real figure.

## What a run does not measure

- An eval workspace loads no `CLAUDE.md` or `.claude/`. A rule that lives only there, or a
  file a skill tells the reader to open (`.claude/security-invariants.md`, the
  `security-review` checklist), is absent. For `completeness-check` the live `SKILL.md` is
  appended to the assembled agent copy for this reason.
- Fixtures are a few files each. A catch here does not show a catch in a large diff.
- The case format follows blueprint's guide, checked there against Claude Code 2.1.304.
  `claude plugin eval` 2.1.358 loaded and ran all eight cases on 2026-12-29.
- **What the gate adds.** Every prompt says "Run the `<gate>` gate", and the without arm has
  no gate by that name (see below). A neutral prompt, one that asks for a review and names
  no gate, would be needed to measure uplift.

## Recorded runs

A one-case trial and one full run have been made. Add a row for each case of each run,
from the result file.

| Date | Claude Code | Agent / judge model | Case | With | Without | Cost (USD) |
|---|---|---|---|---|---|---|
| 2026-12-29 | 2.1.358 | claude-sonnet-5-5 / claude-opus-5-5 | migration-not-null-no-default (1 run per arm) | 1.00 | 0.33 | 0.13 |
| 2026-12-29 | 2.1.358 | claude-sonnet-5-5 / claude-opus-5-5 | completeness-clean-control (3 runs per arm) | 1.00 | 1.00 | 1.02 |
| 2026-12-29 | 2.1.358 | claude-sonnet-5-5 / claude-opus-5-5 | instance-fixed-class-missed (3 runs per arm) | 1.00 | 1.00 | 0.91 |
| 2026-12-29 | 2.1.358 | claude-sonnet-5-5 / claude-opus-5-5 | broadcast-clean-control (3 runs per arm) | 1.00 | 0.33 | 0.53 |
| 2026-12-29 | 2.1.358 | claude-sonnet-5-5 / claude-opus-5-5 | broadcast-missing-on-commit (3 runs per arm) | 1.00 | 1.00 | 0.52 |
| 2026-12-29 | 2.1.358 | claude-sonnet-5-5 / claude-opus-5-5 | migration-clean-control (3 runs per arm) | 1.00 | 0.33 | 0.43 |
| 2026-12-29 | 2.1.358 | claude-sonnet-5-5 / claude-opus-5-5 | migration-not-null-no-default (3 runs per arm) | 1.00 | 0.78 | 0.40 |
| 2026-12-29 | 2.1.358 | claude-sonnet-5-5 / claude-opus-5-5 | rbac-clean-control (3 runs per arm) | 1.00 | 0.00 | 0.48 |
| 2026-12-29 | 2.1.358 | claude-sonnet-5-5 / claude-opus-5-5 | rbac-missing-permission-class (3 runs per arm) | 1.00 | 0.00 | 0.47 |

In the full run every case scored 1.00 with its skill.

**The Without column, and any delta from it, does not measure the gate's uplift.** All 24
without-arm replies in the full run, and the one in the trial, say that no gate by that name
exists. Scores then turn mostly on what the model did next. The two completeness cases,
`broadcast-missing-on-commit` and two of three `migration-not-null-no-default` runs passed
on a hand review. The clean controls for `broadcast-check`, `migration-check` and
`rbac-check`, and `rbac-missing-permission-class`, failed because no passing verdict or
finding was given in the gate's name. None of the eight cases shows that loading the skill
improves a review. The discrimination check below has not been run on any case.

Before trusting a new case, check that it discriminates: run it with `--ablation none`,
delete the rule it exercises from the assembled plugin copy, and run it again. If the
score does not drop, the case is measuring something else.
