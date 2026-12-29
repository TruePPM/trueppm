# ADR-1324: Cost model — project budget, one resource rate, actual cost from time entries

## Status

Accepted (2026-11-06)

## Context

P3M layer: **Programs and Projects** (budget, earned value) and **Operations** (time
entries priced at a rate). OSS, ratified on #754 (2026-09-17): a PM needs cost tracking
to run a program. Date-effective rate cards, rate history and retroactive reapplication
are enterprise#45 and are out of scope here.

Before this ADR nothing in the model carried money. `RollupKpi.COST_VARIANCE` and
`BUDGET_UTILIZATION` resolved to `"no_cost_data"` unconditionally
(`program_rollup.DEFERRED_KPI_REASONS`), and `AggregationPolicy.WEIGHTED_BY_BUDGET`
always fell back to `average` with `policy_available: false` (ADR-0088). Those are three
shipped settings controls that could never compute (#3426, the #3297/#3299 dead-control
class). The user ruled on 2026-11-05 to make them compute rather than hide them.

Downstream consumers this ADR designs for but does not build:

- **#4809** prices Monte Carlo runs from these rates and adds `p50_cost` / `p80_cost`. It
  reuses the server facts named here (`budget`, `actual`, `cost_computable`,
  `missing_rate_count`, each with `as_of` and a definition), so it adds only percentiles.
- **#4810** is the cost UI: People › Rates, Project Settings › Budget, and a rate-edit
  preview. It requires the RBAC rule and the preview endpoint defined here.

Facts that were verified in the tree before deciding (2026-11-06):

- `TimeEntry` (`apps/timetracking/models.py`) always FKs a `Task`, stores integer
  `minutes`, and soft-deletes. There is **no PTO or non-project time code** anywhere in
  the model.
- `Resource.user` is a plain FK, **not unique**, so one user can back several resources.
- The project's existing percent complete is the list annotation
  `Avg("tasks__percent_complete", filter=tasks__is_deleted=False)` (ADR-0171,
  `ProjectViewSet.get_queryset`, serialized by `ProjectSerializer.get_percent_complete`).
- Project roles are self-grantable: `POST /projects/` makes the caller Owner.
  `WorkspaceRole` (a stored `WorkspaceMembership`) is not self-grantable
  (`is_workspace_admin`, #3569).
- No currency exists anywhere in the model.

## Decision

### 1. Data model (three nullable columns, one audit verb)

| Field | Type | Meaning |
|---|---|---|
| `Workspace.currency` | `CharField(3)`, default `"USD"`, ISO-4217 shape `^[A-Z]{3}$` | The one currency every amount is in. |
| `Resource.cost_rate` | `DecimalField(12, 2)`, null, `>= 0` | **Hourly** cost in workspace currency. `null` means unrated. `0` is a real rate (a volunteer or a donated resource) and counts as rated. |
| `Project.budget` | `DecimalField(16, 2)`, null, `>= 0` | BAC (budget at completion) in workspace currency. `null` or `0` means no budget. |
| `AuditEventType.RESOURCE_RATE_CHANGED` | new choice | Rate changes are written to the workspace audit log, which is Admin-only. |

The model has **one current rate per resource, with no history**. Changing a rate
**re-costs every past entry** for that resource. This is intended, and the preview
(§5) exists so it is never a surprise. Rate history belongs to enterprise#45.

There is **one currency and no FX**. The workspace setting is a label for amounts; it
does not convert them. Changing it re-labels existing amounts and converts nothing. The
docs and the settings help text say so.

The rate lives on `Resource`, not `User`. A non-human resource cannot carry one:
ADR-1751 superseded that part of this section (2026-12-29). A resource whose
`resource_kind` is not `person` is not costed in 0.5, and setting a rate on it is refused. A
resource nobody has given a kind is a person and keeps its rate.

## Alternatives considered

| Option | Pros | Cons |
|---|---|---|
| Rate on `User` | One rate per person | Ties a rate to an account, and not every person in the catalog has one |
| `RateCard` model with effective dates | Correct historical cost | enterprise#45's scope (ruled 2026-09-17) |
| Rate visible to any project Admin+ in the catalog | Simpler | Self-grantable via `POST /projects/` (#3569) |
| `cost_rate` writable via `PATCH` + separate preview | REST-conventional | Two code paths that can drift. #4810 requires one endpoint |
| Rollup computes over the budgeted subset of projects | Always shows a number | A confident wrong total. Reasons are actionable instead |
| Per-project mean for `budget_utilization` | Honors the policy | Overweights small projects. A ratio of sums is the EVM-standard roll-up |
| Exclude `budget` from `HistoricalProject` entirely | No history leak class | Loses the budget audit trail (CC8.1) |

## Consequences

- The three #3426 controls compute. Each failure names an action: set a budget, or rate
  N people.
- #4809 adds only percentiles on top of `project_cost_facts`.
- Changing a rate re-costs history. This is documented, previewed and audited.
- New fields that serialize Project generically must consider `budget`. The leak-path
  tests are the tripwire.

## Implementation notes

- Affected packages: api, web (the rollup types and reason copy live in
  `features/programs/ProgramOverviewPage.tsx` and
  `features/settings/program/useProgramRollupConfig.ts`; `src/api/types.ts` needed no
  change), and website docs.
- Migration required: yes. Three additive `AddField`s in `workspace`, `resources` and
  `projects` (with `historicalproject`), plus an `AlterField` on `AuditEvent.event_type`
  choices. No constraint and no data repair. Rolling-update safety (migration rule 8),
  per column: `budget` and `cost_rate` are nullable, so an old pod's INSERT that omits
  them writes NULL. `Workspace.currency` is NOT NULL, so it carries `db_default="USD"`
  as well as `default`. With a Python default alone, `AddField` adds a column default
  and then drops it, and an old pod saving the Workspace would insert a
  `HistoricalWorkspace` row without the column and fail NOT NULL during the rollout.
  `sqlmigrate workspace 0030` now shows `ADD COLUMN currency ... DEFAULT 'USD' NOT NULL`
  with no `DROP DEFAULT`.
- API changes: `ResourceSerializer.cost_rate`, `ProjectSerializer.budget`,
  `WorkspaceSettingsSerializer.currency`, `POST /resources/{id}/rate/`,
  `GET /projects/{id}/cost/`, and rollup `policy_unavailable_reason`, new reasons and
  detail counts.
- OSS (trueppm-suite). No enterprise import.

### Durable Execution

1. Broker-down behaviour: N/A. No async side effect; all reads and the rate write are synchronous.
2. Drain task: N/A. Nothing is dispatched.
3. Orphan window: N/A.
4. Service layer: `apps/projects/cost.py::project_cost_facts` (read) and
   `apps/resources/services.py::set_resource_rate` (write).
5. API response on best-effort dispatch: N/A. Synchronous 200.
6. Outbox cleanup: N/A.
7. Idempotency: setting the same rate twice is a no-op write (no audit row when the rate
   is unchanged). `dry_run` is pure.
8. Dead-letter / failure handling: N/A. A failed write rolls back with the request transaction.

### On Acceptance

- [x] Open issues naming this ADR re-read: 0. The ADR is new; #754, #3426, #4809 and #4810
      already carry the post-decision scope (#754's 2026-09-17 and 2026-09-26 comments).

### Addendum: forecast measures (#4852, #4848)

**Status: UNVERIFIED against the PMBOK / PMI Practice Standard for EVM, awaiting human confirmation (#4852 AC1).**

`GET /projects/{id}/cost/` now also reports, each as `{available, value | reason}`:

- CPI = EV / AC
- EAC = BAC / CPI (the typical-variance variant: cost efficiency so far continues)
- ETC = EAC − AC
- VAC = BAC − EAC
- TCPI = (BAC − EV) / (BAC − AC)

The typical-variance EAC was chosen because it needs no input beyond BAC, EV and AC, and it is the most commonly published default. The sources consulted were secondary only (PMI library articles and practitioner sites, per #4852); the standard itself was not retrieved. EV was unchanged by that addendum. Its basis was later decided by ADR-1447 (duration-weighted, #4853).

Undefined denominators return no value with a reason (`no_actual_cost`, `no_earned_value`, `budget_exhausted`), never 0 or infinity. Rate-change history is not recorded because rates have no history (this ADR, §2), a deliberate limit. A `provenance` block (#4848) names the inputs and marks each figure computed or restricted. The program rollup cost KPIs do not carry it: they already report `available`/`reason` and the missing-budget and missing-rate counts per KPI, and their inputs are the per-project figures.

### Addendum: the Rates screen (#4810, 2026-12-24)

- **People tab order.** One order: **Capacity, Directory, Rates, Timesheets, Grants**. Pass 3 drew Directory first and #4761 made Capacity the landing tab. Capacity stays first because it is the landing tab, and a landing tab in second place reads as a mistake. The rest keep the Pass 3 order. Grants is last: it is an occasional admin task. Rates shows only to a workspace Admin or a Rate editor, and Grants only to a workspace Admin; a direct link by anyone else says who can help.
- **The #4810 body is wider than §4.** It says "workspace admins and project PMs". §4 wins: a project Admin sees rates only on their project's cost summary, for people who logged time there, and gets no Rates tab.
- **The preview is what the server applies.** The Pass 5 phone frame says a rate applies "from the date you set, and earlier costs don't change", shows a "from" date on each row, and draws an error for a locked timesheet period. None of that exists: a rate has no date and re-costs every past hour (§1), so no period can refuse it. The screen states the re-cost and shows whatever refusal the server returns.
- **Coverage.** `GET /resources/rate-coverage/` (workspace Admin or Rate editor) returns workspace-wide logged, priced and unpriced hours and the missing-rate count. Hours and counts only: no project, person or amount.
- **Monte Carlo and expenses (#4905).** `p50_cost` and `p80_cost` start from `actual_cost` (labor plus expenses to date), not labor alone. Expenses are a fixed addition to every run. Expenses dated after today are left out, so the definition "actual to date + remaining assigned hours x rate" stays true.

### Addendum: the weekly digest's cost line (#4850)

**Problem.** The program-health digest (ADR-0663) carried no cost, so a sponsor learned a program was over budget only if a PM told them. #4850 asked for "variance and utilization, RAG-banded" under "a viewer-less rule that never exposes budget ratios". Those two asks contradict each other: utilization is AC / BAC, a budget ratio by definition, and any band over it states an inequality about the budget. So "never exposes the ratio" cannot mean "nothing budget-derived ever reaches a digest"; a cost line with no budget-derived content is no cost line. The premise that the digest is viewer-less is also only half true. `compute_program_rollup` is called with no `cost_viewer`, but every digest is built for one known recipient.

**Decision: gate on the recipient, then send only a band.**

1. **Policy.** The program's existing `rollup_enabled_kpis` decides. If neither `cost_variance` nor `budget_utilization` is enabled, the line reads *Cost: not tracked in this program's rollup*. No new setting: a program Admin who did not put cost in the rollup has not put cost in front of the sponsor either. Any program member can already read the enabled list, so the reason discloses nothing.
2. **Floor.** The recipient must be program Admin+ (their live `ProgramMembership`) **and** project Admin+ on every contributing project, the rollup cost KPIs' floor (§4, L14b). Otherwise the line reads *Cost: restricted to managers of every project*. Both checks run before any budget is read, so a restricted recipient's digest is the same whatever the budgets are, including whether one is set.
3. **Content.** An entitled recipient gets a **band or a reason from a closed vocabulary, never a figure**: no amount, no ratio, no count. Bands: *over budget* (`critical`, utilization > 1), *spending ahead of progress* (`at_risk`, cost variance < 0), *within budget* (`on_track`). Reasons: the two §3 reasons (*a project has no budget*, *someone has no rate*), and *no projects yet*. Each band is a strict inequality over the two rollup figures as the overview shows them, so there is no threshold to tune and a caller holding the rollup can reproduce the band (`program_rollup.cost_health_band`).
4. **Listing.** A program whose cost band is `at_risk` or `critical` is listed even when its schedule is fine. Only an entitled recipient can trigger that, so whether a program is listed tells nobody else anything.
5. **Health dot unchanged.** The digest's schedule-health band stays viewer-less: the plain average for a budget-weighted program (§3). Only the cost line is recipient-gated.

**Why a band and not the figures, even for an entitled recipient.** The overview shows a cost figure only while the reader's access is live. A digest is pushed: email and the in-app inbox keep it after the recipient's role is revoked, it can be forwarded, and it cannot be recalled (the reasoning behind #3456 and #3523). A band is the coarsest statement that answers the sponsor's question, "is it over budget?", and the figure is one click away on the overview, behind the live gate. Banding coarsens what is disclosed; it does not replace the gate. The gate decides who receives the band at all.

**Tests** (`tests/apps/notifications/test_digest_cost_line.py`). Two non-interference tests pin the boundary: halving a budget doubles the ratio but leaves an entitled recipient's digest byte-identical within a band, and a restricted recipient's digest is identical across within budget, over budget and no budget. A third test checks that every rendered cost segment belongs to `COST_LINE_VOCABULARY` and contains no digit. Negative controls: with the project half of the floor removed, the program-Admin-but-not-project-Admin test fails, and with the program half removed, the sub-Admin recipient tests fail.

**Leak path L18.** Weekly program-health digest (email + inbox): recipient-gated band or reason only (this addendum).

**Performance.** Per listed-candidate program, `program_cost_health` adds nothing when cost is not configured or the recipient is below program Admin. Otherwise it adds two queries plus `project_cost_facts`' fixed six. The per-user cap of 25 programs (ADR-0663) bounds the total.

**AI parity.** The band is not a new server field. It is a pure function of the two rollup cost KPIs, which `get_program_health` already returns to an entitled caller, and its rule is stated here and on the cost model docs page.

### Addendum: the program cost gate is deliberate (#4851, 2026-12-24)

**Question.** A PMO director or sponsor rarely holds project Admin on every project, so the rollup cost KPIs are the figures they are least likely to see. Should a program-scoped cost-viewer grant see totals without per-person lines or rates? The finding came from a simulated persona panel, not from a user report.

**Decision: no. Keep §4 unchanged** (program Admin+ and project Admin+ on every contributing project). No new role, grant or permission. A rollup total over budgets the reader cannot see still reveals their ratios (§3), and a totals-only grant would be a second path to cost data that every leak path in §7 would have to honor.

**Consequence.** Some program sponsors will see cost as restricted. The program overview (both shells) and the rollup settings preview therefore say why and who can grant access: the Project Admin of each project (only that role changes a project's members) and, for the program role, a Program Admin. The text is identical for every restricted caller, names no project and carries no amount. The weekly digest line is unchanged (closed vocabulary, above).

**Revisit** if real users report that the people who need program cost cannot reasonably be made Project Manager on each project.

### Addendum: cost on share links (#4810, 2026-12-27)

**Question.** A Project Manager wants to send a sponsor who has no account a status update that includes cost. A share page is readable by anyone holding the link, and cost is project Admin+ (§4). What may the page carry?

**Threat.** The page is anonymous, so its readers include the project's own members, who may not see cost and who know their own hours. The figure to protect is a person's rate:

- A **live** total can be polled. Log one hour, read the total again, and the difference is that person's rate.
- An **exact** total over one or two priced people divides back to a rate, for one of the two by subtracting their own cost.
- A total that one person **dominates** divides back almost as well, however many others there are. One person with 16,667 hours beside two with 100 hours each gives a total within about 2% of that person's rate times their hours.
- **P80 cost** is the actual cost plus simulated remaining labor. The page shows both, so a reader can subtract, and the remaining labor may be one person's.
- Any copy that outlives "off" (a server cache, a browser cache, a stored snapshot) keeps publishing after the Project Manager has stopped.

**Decision.** `Project.show_cost_on_share_links`, off by default, in Project settings › Budget.

1. **Which links.** Only a **status-update** link made while the setting is on. Board and schedule links never carry cost.
2. **Which figures.** Budget, actual cost, P80 cost, the currency and the time they were computed. Nothing per person, no hours, no count of people, no variance or utilization.
3. **Frozen, on the link.** The figures are computed once, when the link is made, and stored on `ShareLink.cost_snapshot`. They are never in `StatusUpdate.snapshot`, which every project member reads, and never in its PDF.
4. **Coarse.** Actual cost and P80 cost are published to two significant digits. The budget is shown as entered: a person typed it, and it holds nobody's rate.
5. **Withheld whole** unless the server can compute cost and the logged labor is spread: at least **three** people have a priced cost, the largest holds at most **50%** of it, and the two largest together at most **80%**. A share equal to a limit passes. Only labor counts: a reader can subtract an expense, so expenses must not make a dominated total look safe. The public payload then says `cost: null` with no reason, because the reason is itself a fact about the project.

   **P80 cost has its own gate**, on the inputs of the run that produced it. Both the labor logged when it ran and the remaining labor it simulated must pass the same three limits separately; then their sum passes too. Remaining labor differs from run to run, so the limits must hold in **every run the engine can draw**, not in one likely schedule. Each person's remaining labor is bracketed by the fewest and the most days the engine can price for them, and each limit is tested with its largest people at their most and everyone else at their least. A percentile is one run's cost or a point between two neighboring runs, so limits that hold in every run hold for the published figure. The bracket follows the engine's pricing, not a second reading of the plan: the remaining planned days are the engine's own (whole elapsed days, so a one-day task at 90% is still priced for the day, not for a tenth of it); a draw is never below the planned duration, so estimates below the plan price the plan and only the part of an estimate above it adds days; a task marked as having no work left is still drawn from its estimates, so it is weighed from zero up to its largest one. Dependencies, constraints, calendars and the data date move dates, not the days priced. What cannot be bracketed before the run is not published: a run with an unrated assignee, and a run that prices any work sized from a team's velocity, whose days depend on the capacity other stories claim. `test_share_cost_engine_parity.py` compares the verdict with `monte_carlo(cost=...)` itself, one person at a time, over generated plans. The verdict is stored with the run (`cost_forecast.publishable`), because rates and assignments may change before a link is made; a run without one is not published. When only this gate fails, `p80_cost` is null and the other figures stay.
6. **Turning it on** changes no link that already exists. **Turning it off** removes cost from every link at once: the same transaction erases the stored figures, the serve path checks the setting again on every request, a payload with cost is cached under its own key and sent `no-store`. Turning it on again does not bring them back. A page already open in a browser keeps what it shows until it is reloaded.
7. **Who.** A signed-in project Admin or Owner. Every API token is refused, an Admin's own included, as for making a link. It cannot be set when a project is created and is not copied by `copy_settings_from`. Below Admin the field is absent, like `budget`.
8. **Audit.** `HistoricalProject` records each change with who made it, and the project's changelog shows it. Every project member can read that entry: that cost was made public is something the team may know, and the entry holds no figure.

**Accepted residual.** A Project Manager who makes several links as time is logged publishes several rounded totals, and two of them can differ. Rounding to two digits means the difference shows a rate only when one person's new time moves the total by more than its rounding step. The spread limits and the two digits **reduce what a reader can infer; they do not eliminate it**. A reader who knows a person's hours still learns an upper bound on their rate, and one who also knows other people's pay learns more. At the 50% limit the bound is about twice the rate. The limits (`cost.PUBLIC_COST_MIN_PEOPLE`, `cost.PUBLIC_COST_MAX_TOP_SHARE`, `cost.PUBLIC_COST_MAX_TOP_TWO_SHARE`, `cost.PUBLIC_COST_SIGNIFICANT_DIGITS`) are judgments, not measurements.

**Concurrent edits.** A project save writes every column, so each full save (the project PATCH, delete, restore) first locks the row: the project PATCH, delete and restore reload the whole row (`row_locks.lock_project_for_write`), and the soft delete service re-reads the setting (`share_services.lock_share_cost_setting`). Otherwise an unrelated edit loaded before "off" and saved after it would turn cost on again. "Off" erases the stored figures whatever value the request had loaded.
