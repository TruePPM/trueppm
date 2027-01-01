---
title: Known Issues
description: The maintained list of defects and limitations in what 0.4 ships — each one naming its tracking issue and target release where one exists.
documentedFor: "0.5"
---

This page lists **defects and limitations in what TruePPM already ships**. It is the
companion to [What TruePPM Doesn't Do Yet](/overview/what-it-does-not-do/), which
covers capabilities that were never built. The split is worth keeping straight:

- *Doesn't do yet* — resource leveling, cost and earned value, a mobile app. Absent
  by plan.
- *Known issues* (this page) — something that exists but is wrong, incomplete, or
  slower than it should be.

Every entry names its tracking issue and target release where one exists. When an
issue closes, its entry comes off this page.

## What holds up

Read the list below with this in mind. An independent assessment of TruePPM 0.4-beta.1
(2026-09-17) installed `trueppm-scheduler` from PyPI with no `--pre` flag and reproduced all
three values in the README exactly. It found the Monte Carlo seed-reproducible and ran a
2,000-task chain through the engine in 0.05 s. The falsifiability claim — that you can
check our numbers yourself — holds. The assessment did not drive the web UI, so it says
nothing about the interface.

The deterministic single-project CPM pass is the most mature part of TruePPM and the part
we are most confident in. Nothing on this page removes that. What follows is where the
edges are, ordered so that what is most likely to affect your day-to-day work comes first
and engine internals and test-tooling scope come last. Each entry ends with what it means
for you, what to do instead, and where it is tracked.

:::caution[0.4 is pre-1.0]
0.4 is the first release we ask anyone to run a real project on. It is a stable 0.x
release, not a 1.0 GA, so the public API may still change. The [roadmap](/overview/roadmap/) is the authoritative Shipped / Underway /
Planned record; where this page and the roadmap disagree, the roadmap wins.
:::

## Scheduling engine

These are the edges of the scheduling engine.

### Lag counts calendar days, but duration counts working days

A task's duration is counted in working days. The lag on a dependency is counted in
calendar days, and the resulting date then moves forward to the next working day. The
two units meet on the same timeline, so a weekend or holiday can absorb a short lag.

- **Impact:** a two-day lag after a Friday finish can have no visible effect. A plan
  built on Microsoft Project's working-time lag will not reproduce exactly. See
  [Scheduling conventions](/features/scheduler-conventions/).
- **Workaround:** enter the lag as the number of calendar days you mean, and check the
  successor's date around weekends and holidays.
- **Open** — whether lag should be able to count working days is tracked in
  [#2535](https://gitlab.com/trueppm/trueppm/-/issues/2535). The 0.5 web app will show
  the unit as "d lag (calendar)" in its link editors and link lists; 0.5 will not
  change the unit itself.

### Monte Carlo what-if runs on the request thread

Through 0.4 every Monte Carlo simulation executes inline in the HTTP request cycle,
gated only by a per-user rate-limit scope. On a large project at a high run count this
occupies a web worker for the duration of the simulation. Once 0.5 ships, only the what-if
(`GET /projects/{id}/monte-carlo/whatif/`, two simulations per call) will still run
this way. The Schedule's task drawer will ask it too from 0.5, only when you press the button
and within the same rate limit.

- **Impact:** a slow simulation can crowd out other requests on a small deployment.
- **Workaround:** lower the run count; the P50 and P80 dates settle well before the
  default 1 000 runs on most networks, but the P95 is still noisy at 1,000 runs (about twice
  the day-to-day movement of the P50 on the engine's own measurement; see
  [Statistical precision](/features/monte-carlo/#statistical-precision-at-low-run-counts)).
- **Partly fixed in 0.5** — [#2273](https://gitlab.com/trueppm/trueppm/-/issues/2273) <!-- known-issues-ack:closed -->
  moves the forecast run (`POST /projects/{id}/monte-carlo/`) onto a Celery worker: the
  endpoint will answer `202` with a task-run id for the client to poll, and the web app
  will do that polling for you. API clients that read the forecast from the `POST`
  response will need to read `GET /projects/{id}/monte-carlo/latest/` once the run
  succeeds. Below
  Scheduler, or under the minimum run count, the run is not stored as the latest
  forecast, so the caller's own result is in the task run's `result_summary.result`
  rather than `latest/`.
- **The what-if will stay synchronous, and stop holding the database** — in 0.5
  [#5067](https://gitlab.com/trueppm/trueppm/-/issues/5067) <!-- known-issues-ack:closed -->
  will run it outside the request transaction and release its database connection
  before simulating, so a slow what-if will no longer pin a database connection. It will
  keep its `200` response, its tighter `monte_carlo_whatif` throttle and its
  `MC_MAX_CONCURRENT` slot; what remains is the web worker it occupies while it runs,
  which that slot bounds per process. Moving it to a worker as well was considered and
  declined ([ADR-1430](/architecture/decisions/), 2026-11-25 addendum): it would turn a
  read into a queued job every caller has to poll.

### Program-scoped Monte Carlo is not exposed — stretch goal for 0.6

The program schedule view computes a **program-true critical path** across member
projects, but only deterministically. There is no program-scoped Monte Carlo
endpoint and no MCP tool for it, so the one scope where a confidence date matters
most is the scope that cannot produce one.

The engine restriction that made this impossible lifted in 0.4
([#1385](https://gitlab.com/trueppm/trueppm/-/issues/1385) <!-- known-issues-ack:closed -->
— `monte_carlo()` honors per-task calendars, see [ADR-0672](/architecture/decisions/)).
What remains after that is the API surface, which is why this entry is separate.

- **Impact:** a program manager gets a deterministic finish date with no band around
  it. Ask for a what-if at program scope over MCP and the tool cannot answer.
- **Workaround:** run Monte Carlo per member project and reason about the
  combination manually — this understates joint risk and is not a substitute.
- **Stretch goal for 0.6, not committed** — [#2467](https://gitlab.com/trueppm/trueppm/-/issues/2467). It lands only if there is time.

### A project's forecast takes other projects' dates as certain

In 0.4, everything computed for one project alone ignores its accepted dependencies on other
projects: the Monte Carlo forecast, its what-if and the date derivation. A task that waits on another project is treated as if it could start at once, so a P80 can be
earlier than the project's own CPM finish, and the program P80 built on it can be too early
as well.

From 0.5, each of them, and the new schedule what-if and driving chain, will hold such a
task at the start or the finish the other project's scheduled dates allow. The derivation and the driving
chain will name the task it waits on. The
other project's own uncertainty will still not be simulated, and the response will say so.
See [Work that waits on another project](/features/monte-carlo/#work-that-waits-on-another-project).

- **Impact:** in 0.4, do not quote the forecast of a project that depends on another one.
  From 0.5, read it as "if the other project finishes on its scheduled date".
- **Workaround:** the [program schedule](/features/program-schedule/) computes the finish
  with every accepted link in place. After upgrading, rerun the forecasts of projects that
  depend on others; the program P80 will name the ones that still need it.

### The risk register does not affect the forecast — planned for 0.6

:::note[Ships in 0.5]
The help popover on the Risk register heading, described below, ships in 0.5. On 0.4
the register shows no such note; the forecast's own help text already says the register
is not included.
:::

The risk register and Monte Carlo are separate systems that do not exchange
information. A risk's severity is the product of two 1–5 ordinals; a simulated
finish date is computed from three-point estimates and team velocity. Nothing
connects them.

The register's `probability × impact` score therefore says nothing about the
schedule. A high-severity risk sitting on a task with weeks of total float moves
the finish date not at all, while a low-severity risk on the critical path may be
the single largest driver of the P80 — and the register ranks them the other way
around. Linking a risk to a task (which the register supports) records the
relationship for a human to read; it does not reach the engine.

- **Impact:** P80 does not reflect known risks. The register cannot answer "what
  would mitigating this buy me?", so mitigation work completes without the forecast
  moving.
- **Workaround:** give the affected task all three estimates (optimistic, most
  likely, pessimistic) and widen the pessimistic one. This is a genuine workaround with genuine costs, and it is worth
  knowing what they are: a 40%-likely 10-day event is not a wider spread but a
  second peak, and PERT-Beta cannot represent one — it spreads probability across a
  gap the real distribution does not have. The padding is also unattributable
  (nothing records which risk it was for, so it is never removed when the risk
  closes) and uncorrelated (one risk affecting five tasks becomes five independent
  spreads, which understates the tail rather than overstating it).
- **Fix planned for 0.6** — the engine work is risk drivers
  ([#4137](https://gitlab.com/trueppm/trueppm/-/issues/4137)), milestoned for 0.6;
  [#3660](https://gitlab.com/trueppm/trueppm/-/issues/3660) tracks the gap until it lands.
  Per [ADR-0711](/architecture/decisions/), risks become
  first-class simulation inputs, with one shared draw per risk per iteration across
  every task it touches. The design closed as
  [#2556](https://gitlab.com/trueppm/trueppm/-/issues/2556) <!-- known-issues-ack:closed -->
  (that issue tracked the ADR, not the build — verified against `main` for #3628:
  the `engine/` package still has no `RiskDriver` concept).
  The web app will say so where you read the numbers: the forecast's "How these dates are
  computed" help already states that the register is not included, and the Risk
  register heading will carry a help popover that says a risk's score does not move the
  forecast and links back to this entry.
- **Cost impact is a separate axis and lands later.** ADR-0711 treats schedule and
  cost as the two axes a simulation can answer. The released versions have no cost
  data model. 0.5 ships a labor cost model: a project budget, a resource rate, and
  actual cost from logged time
  ([#754](https://gitlab.com/trueppm/trueppm/-/issues/754)) <!-- known-issues-ack:closed -->
  (the issue is closed because that model merged — verified against `main` for #754:
  `projects/cost.py` exists). From 0.5, the Python engine's Monte Carlo will price
  each simulated schedule at resource rates and report a P50 and P80 cost beside the
  dates, served on the cost breakdown. The browser will not price runs in 0.5, and the Rust/WASM engine, planned for removal after the 0.5 tag, will not either. That cost comes
  from duration uncertainty priced at resource rates, not from risk-register impacts,
  which stay schedule-only. Recorded expenses (rentals, cloud, licenses, agent token
  bills) are added to actual cost in 0.5 but are not simulated; burn-rate and
  usage-priced costs follow later
  ([#2557](https://gitlab.com/trueppm/trueppm/-/issues/2557)). Risk impact on scope,
  quality, safety, and compliance is recorded but deliberately never simulated or
  folded into a combined score.

### Velocity-driven P80/P95 is a lower bound — planned for 0.5

For sprint-delivered work sampled from team velocity, each run's sprint horizon is
clamped. Runs that have not burned down by that horizon are clamped to it rather
than sampled further, which truncates the slow right tail.

The weekly-throughput sampler used by a continuous-flow board clamps its horizon the
same way, so the same caveat applies to the throughput forecast.

- **Impact:** for a team with high throughput variance, the agile P80/P95 is
  optimistic — a loose lower bound rather than an unbiased estimate. The bias runs in
  the unhelpful direction.
- **Workaround:** treat a velocity-driven P95 as a floor. Three-point (PERT) estimates
  are not affected.
- **Surfaced in the product:** every affected number carries a "a floor, not a
  percentile" qualifier and a help icon explaining the clamp — on the backlog
  forecast, the sprint release-horizon chips, and the board's flow analytics card.
  See [Interpreting results](/features/monte-carlo/#velocity-and-throughput-forecasts-are-a-floor).
- **Fixed in 0.5 for the project Monte Carlo forecast** — [#2469](https://gitlab.com/trueppm/trueppm/-/issues/2469); the backlog and throughput residual is tracked in [#5239](https://gitlab.com/trueppm/trueppm/-/issues/5239). <!-- known-issues-ack:closed -->
  From 0.5 the project Monte Carlo forecast will size each run's sprint horizon from
  the spread of the team's velocity history, so a lumpy team's slow runs will be
  sampled rather than clamped and its P80/P95 will be an estimate. Only a hard cap
  (10,000 sprints, or the longest span the engine can represent) will still cut a
  run off, and the response's `velocity_saturated_runs` will count any run it did.
  The backlog forecast and the weekly-throughput forecast will keep the fixed horizon:
  they will report a cut-off with `horizon_saturated`, so a caller can tell a
  truncated P80/P95 from an ordinary one, but their percentiles will still be lower
  bounds when it is true.

## Resource management and capacity

### Some capacity figures do not count an assignee-only task

There are two ways to record who is working on a task, and only a resource assignment
states units: from 0.5 an assignee alone will be estimated at full time (ADR-1552), and
through 0.4 it adds no load. Setting a task's **assignee** names the person responsible. Either an
assignee or a resource assignment grants a Member the "edit and delete their own tasks"
permission. Adding a **resource assignment** — a person
plus the fraction of their time the task takes — states how much load the task carries.

Through 0.4, a task that has an assignee but no resource assignment is real, visible,
and owned, while counting as **zero load** in every capacity view, and nothing in the
product says so.

- **Impact:** a resource manager reading the heatmap can see someone as available while
  they carry assigned work. The numbers are internally consistent — they sum exactly
  what they say they sum — but they will disagree with what a team is actually doing if
  assignments were made the simpler way.
- **Workaround:** add a resource assignment (with units) to any task whose load should
  appear in capacity views, not only an assignee. A task that has both is counted once,
  from the assignment. The assignment has to be on a resource **linked to the
  assignee's user account** — one on a different resource does not stand in for them.
- **Partly fixed in 0.5** — [#3059](https://gitlab.com/trueppm/trueppm/-/issues/3059). <!-- known-issues-ack:closed -->
  0.5 will count an assignee-only task at an assumed full-time load (`1.0`) in three
  places: the overallocation indicator on a task, the **overallocated** row in the
  project's attention feed, and the overallocation warning shown when you assign
  someone. The task indicator and the attention row will say when that estimate is
  part of the over-capacity day. The assignment warning flags any such task on the
  assignee, wherever it falls. From 0.5 the heatmap, daily utilization, the Team summary,
  the Overview utilization card, the over-allocation email and People load will count it
  the same way ([#4936](https://gitlab.com/trueppm/trueppm/-/issues/4936)). <!-- known-issues-ack:closed -->
  The API will flag each estimated day or week (`includes_estimate`), and the
  over-allocation email will say when an estimate is part of the load. In the web app,
  People load will mark each estimated week with **≈**; the Resources **Utilization**
  view will count the estimated and uncounted tasks; the Overview utilization card and
  the utilization help on the heatmap will say that an assignee alone counts as full
  time. The heatmap and the daily utilization cells will not be marked individually.
- **Decided for 0.5** — [#3605](https://gitlab.com/trueppm/trueppm/-/issues/3605). <!-- known-issues-ack:closed -->
  Both fields stay, and an assignee-only task will count as a marked full-time estimate
  (ADR-1552). A task whose assignee has no linked resource will still add no load;
  `GET /projects/{id}/utilization/` will count those tasks in
  `unlinked_assignee_task_count`.
- **What will still be missing in 0.5** — [#5290](https://gitlab.com/trueppm/trueppm/-/issues/5290).
  The allocation timeline, program resource contention, the booking-conflict check and
  sprint capacity will still read resource assignments only.

## Baselines

### Baseline comparison is a table, not a Gantt overlay — ships in 0.5

0.4 brings baseline capture, management, and comparison into the app, but the
comparison is a text table in the task drawer. The planned-vs-current **ghost-bar
overlay on the Gantt is not in this release**; it ships in 0.5 as **Display → Chart →
Baseline bars**.

- **Impact:** you can see that a task slipped and by how much, but you cannot see the
  slip drawn against the plan on the timeline, which is the reading most people expect
  from the word "baseline".
- **Workaround:** none — use the drawer's comparison table.
- **What to do:** capture baselines as usual; the data is all there. Read slippage from
  the drawer table until the overlay lands.
- **Fix ships in 0.5.** The legend previously carried a stray "Planned baseline" swatch with no matching draw
  call behind it — that was [#2696](https://gitlab.com/trueppm/trueppm/-/issues/2696) <!-- known-issues-ack:closed -->
  (closed, fixed): the legend no longer renders it, and the new "Baseline (planned)" row
  appears only while the bars are drawn.

## MCP and agents

### The team-level agent opt-out exists at project scope only

The instance → workspace → program → project cascade that decides whether agents may
read a scope is real and correctly enforced, and the `mcp_enabled` field is already
writable at all three scopes over the API. The **UI** to set it exists only at
**Project settings → Agents**; there is no Agents section on program or workspace
settings in 0.4.

- **Impact:** an operator following the runbook to "Program settings → Agents" or the
  workspace equivalent finds nothing there.
- **Workaround:** set project-scope opt-outs in the UI; workspace and program scope are
  settable through the API (`PATCH /api/v1/workspace/` or
  `PATCH /api/v1/programs/{id}/`), and the instance-wide kill switch is the
  `TRUEPPM_MCP_ENABLED` environment variable (which is enforced first, ahead of every
  other check).
- **Fix ships in 0.5** — the workspace and program Agents sections
  ([#2700](https://gitlab.com/trueppm/trueppm/-/issues/2700) <!-- known-issues-ack:closed -->
  and [#2716](https://gitlab.com/trueppm/trueppm/-/issues/2716)). <!-- known-issues-ack:closed -->

### A computed answer does not name the engine that produced it

Every value the MCP read tools return is computed by the scheduling engine rather than
guessed, and the primary answer tools carry a `why` block explaining the derivation.
In 0.4 they do not carry the provenance envelope
[ADR-0112](/architecture/decisions/) §2 specifies — the stamp naming *which engine
version* produced the number, inline on the answer itself. 0.5 will add it to some
of them, including the driving chain, the schedule what-if and the changeset since
baseline; Monte Carlo forecasts will still not carry it.

- **Impact:** an operator cannot cite an engine version alongside a forecast, or
  reproduce an answer later against the version that generated it. For an agent
  workflow that records what it was told, the answer is attributable to a point in time
  but not to a build.
- **Workaround:** the engine version is captured in the agent-action audit log, so the
  pairing is recoverable after the fact — query `GET /api/v1/agent-actions/` and match
  on the action's timestamp.
- **Tracked on** [#1065](https://gitlab.com/trueppm/trueppm/-/issues/1065), planned for 0.9.
  The related refusal-transparency gap closed with
  [#2689](https://gitlab.com/trueppm/trueppm/-/issues/2689) <!-- known-issues-ack:closed -->:
  a refused agent request now carries its `refusal` envelope — verdict, reason and
  constraint — to the MCP client, per [ADR-0809](/architecture/decisions/).

## Findability and filtering

Today no view except the Board can save a filter by name. In 0.5 the Grid, Schedule and
Product backlog will [save one too](/features/filtering/#save-a-filter-by-name). My Work will not. The
[shared task filter](/features/filtering/) will reach the Grid, Board and Schedule in 0.5.

| Issue | Symptom | Fix planned for |
|---|---|---|
| [#2445](https://gitlab.com/trueppm/trueppm/-/issues/2445) | Saved views are Board-only; Grid, Schedule, Backlog and My Work cannot save a named filter. All but My Work are covered in 0.5 | 0.5 |

**What to do:** keep a saved filter on the Board if you need it again.

## Performance and scale

The measured ceilings themselves are covered on
[What TruePPM Doesn't Do Yet](/overview/what-it-does-not-do/#scale--a-measured-ceiling-and-an-unflattering-one)
and in the [sizing guide](/administration/sizing/#tested-envelope). These are the
specific defects behind them.

| Issue | Symptom | Fix planned for |
|---|---|---|
| [#3381](https://gitlab.com/trueppm/trueppm/-/issues/3381) | Each page of the task list skips the rows before it, and skipping a row still evaluates its per-task subqueries — the last page of a 100 000-task project takes 8.7 s against 0.11 s for the first. This is what makes the load steepen past about 4 000 tasks; below that, the ~2 000-task comfort ceiling is set by the cost of each page itself ([#3382](https://gitlab.com/trueppm/trueppm/-/issues/3382)). Keyset pagination, which removes the skip, made a serial whole-project walk 5 to 19 times faster from 8 000 to 32 000 tasks. The 0.4 Schedule fetches four pages at once, so it opens sooner than its serial walk (3.4 s at 8 000 tasks, against 6.8–8.4 s serially), and the Schedule's own gain from 0.5 is expected to be smaller than that ratio ([sizing](/administration/sizing/#how-this-ceiling-is-raised-in-05)) | Fixed on `main`; ships in 0.5 <!-- known-issues-ack:closed --> |
| [#3119](https://gitlab.com/trueppm/trueppm/-/issues/3119) | The Schedule view loads the whole project before it draws anything — in 0.4, about 2.3 KB of JSON per task, 229 MB at 100 000 tasks | 0.5 |
| [#3831](https://gitlab.com/trueppm/trueppm/-/issues/3831) | In 0.4, schedule recalculation holds about 30 KB of memory per task, so the chart's 2 GiB Celery worker limit can be exceeded from about 50 000 tasks in one project or one cross-linked program. 0.5 will improve this to about 7 KiB per task (measured up to 64,000 tasks on macOS). Whether two 100,000-task recalculations fit the default limit has not been measured | Fixed on `main`; ships in 0.5 <!-- known-issues-ack:closed --> |
| [#3832](https://gitlab.com/trueppm/trueppm/-/issues/3832) | The Schedule has never been measured in a browser at scale: heap size, first paint, and interaction latency above a few thousand tasks are unknown | 0.5 |

**What to do:** below roughly 2 000 tasks per project none of these bite. Above that,
split work across projects in a program rather than one large project, raise the Celery
worker memory limit before about 50 000 tasks in 0.4 (from 0.5, give the worker 3 GiB for
plans near 100 000 tasks, a size that has not been measured), and expect the Schedule view to load slowly.
The sizing guide above has the measured envelope. Each row is tracked by the issue it
links; all are planned for 0.5.

## Accessibility

### A foothold, not full WCAG 2.1 AA conformance

The CI pipeline enforces an axe-core WCAG 2.1 A/AA scan inside the Playwright E2E suite,
and a **critical** or **serious** violation fails the pipeline — that gate runs today, on
every merge, not just in a future release. The 0.4 remediation pass — focus traps across
roughly seventy dialogs, drawers, and popovers, 44px touch targets on the board and
schedule surfaces, contrast fixes in both light and dark themes, live-region
announcements for route changes and async writes, and keyboard operability on the Gantt,
board, and outline — shipped with the 0.4 beta. The axe
gate itself is [#1685](https://gitlab.com/trueppm/trueppm/-/issues/1685) <!-- known-issues-ack:closed -->
and [#2202](https://gitlab.com/trueppm/trueppm/-/issues/2202) <!-- known-issues-ack:closed -->;
the remediation ran across the release rather than under one tracking issue.

What that gate does **not** prove:

- **`moderate` axe findings do not block a merge.** They are being ratcheted in route by
  route as each surface's audit lands, so the enforced floor is narrower than the stated
  commitment.
- **There has been no formal, end-to-end WCAG 2.1 AA audit of the product.** The gate
  above is automated and partial; a professional audit — including manual screen-reader
  and keyboard-only passes — has not been run.

- **Impact:** an evaluator doing PMO due diligence on accessibility will not find a
  conformance statement anywhere in the product docs before this page, because there
  isn't one to give yet. Treat 0.4 as "actively improving, automated-gate-enforced, and
  not yet audited" — not as "WCAG 2.1 AA compliant."
- **What to do:** if you need a conformance statement, run your own audit against the
  running app (the axe gate and the remediation above are a sound starting point, not
  a substitute), and tell us what you find using **Report a bug** below.
- **Fix planned for 0.9** — the formal audit is a GA-hardening item on the
  [roadmap](/overview/roadmap/). It has no tracking issue; the roadmap is the record.

## The second engine (Rust / WASM)

TruePPM ships two CPM implementations: the Python library
(`trueppm-scheduler`, the authority) and a Rust engine compiled to WebAssembly. The
Rust crate is planned for removal after the 0.5 tag
([ADR-1573](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1573-retire-the-rust-wasm-engine-one-full-engine-one-advisory-preview.md)),
and the gap between them is wider than the architecture diagram suggests: it has no
Monte Carlo (below).

### The WASM engine is not wired into the browser — planned for removal after the 0.5 tag

The Rust engine ships as a CI-validated conformance reference. The browser's
drag-preview path still uses a TypeScript CPM worker that approximates the calendar
as a fixed Mon–Fri week.

- **Impact:** the sub-100 ms in-browser drag preview is calendar-approximate. The
  authoritative server CPM reconciles exact dates on commit, so a committed schedule
  is always correct — but a preview can differ from what lands.
- **The fix for the holiday and working-week half lands in 0.5** —
  [#4170](https://gitlab.com/trueppm/trueppm/-/issues/4170) (merged) <!-- known-issues-ack:closed --> sends the project's
  composed calendar to the browser, so the 0.5 preview steps through its holidays and
  custom working week the way the server does. That fix does not depend on the WASM
  engine below.
- **What to do:** treat the drag preview as an estimate and read the dates after the
  drop, once the server has reconciled them. Those are the ones that count.
- **Frozen, planned for removal** — the WASM engine takes no new feature work in the crate. The decision on its fate
  ([#4743](https://gitlab.com/trueppm/trueppm/-/issues/4743), [ADR-1573](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/1573-retire-the-rust-wasm-engine-one-full-engine-one-advisory-preview.md)) is to retire it: the crate is planned for removal after the 0.5 tag, and the TypeScript preview stays the only client-side engine. Wiring the crate into the browser ([#1777](https://gitlab.com/trueppm/trueppm/-/issues/1777)) will not happen. Conformance-parity maintenance for Python-side semantic changes already committed for 0.5 continues.
  Its output is advisory and never produces a refusal; the server has the last word.

### The Rust engine has no Monte Carlo — not scheduled

The Rust engine implements forward pass, backward pass, floats, and incremental
recompute. It has **no Monte Carlo at all**. No client runs the Rust engine for offline
or in-browser recompute, so this limits nothing a user sees today; every probabilistic
answer comes from the server.

- **Impact:** none in the shipped product, because the crate is wired into no client. The
  in-browser drag preview is the TypeScript worker, which computes dates only and never a
  P50/P80/P95.
- **What to do:** run Monte Carlo against the server when you are online; do not expect a
  confidence band from an offline session.
- **Tracked:** not scheduled, and no issue tracks adding Monte Carlo to the Rust engine.
  The decision on the WASM engine's future is made: it is planned for removal after the
  0.5 tag ([#4743](https://gitlab.com/trueppm/trueppm/-/issues/4743), ADR-1573, Accepted), above.

## Test and quality gates

### Mutation testing covers only part of the engine core

Mutation testing proves the suite's assertions catch regressions rather than merely
executing lines. In 0.4 its scope is `models.py`, `derive.py`, and `cli.py`, and **the
`engine/` package — the CPM and Monte Carlo core — is out of scope.** The score floor
within that scope does gate: `MUTATION_MIN` is 0.95 against observed nightly scores of
96.1–97.2%, and a run below it reds. The 0.4 line ran it nightly; on `main` it now runs
weekly, on a Saturday pipeline schedule that sets `MUTATION_TEST=true`. The first sharded
weekly run (2026-12-26) failed: the three non-engine modules scored 94.6% against the
95.0% floor, while the engine modules passed at 92.5% against their 90.0% floor
([#5377](https://gitlab.com/trueppm/trueppm/-/issues/5377)).

Mutation testing lands on the first two engine modules in 0.5, `engine/calendar_math.py`
and `engine/digraph.py`, which every date and ordering computation runs through, scored
under a separate engine floor: `MUTATION_ENGINE_MIN` is 0.90, set from two complete
nightly runs (2026-12-17 and 2026-12-19) that each scored 91.0% (657 of 722 mutants
killed or timed out, 65 survivors). Those survivors have since been triaged: 40 are
now killed by new tests, 21 are equivalent (no input can tell them apart from the real
code), and 4 were in a function that has since been rewritten. The forward and backward
passes will be mutated in 0.5 as a report-only set, with no score floor until CI has
measured them. Milestones, validation, CPM assembly, and Monte Carlo will stay outside
the mutated set; the [conformance page](/architecture/scheduler-conformance/) lists the
exact set.

- **Impact:** the strongest available evidence of assertion strength does not yet
  hold the CPM passes or Monte Carlo to a floor. Where the roadmap describes "mutation testing
  on the scheduler", read it as covering the models/serialization layer (and, once 0.5
  ships, the calendar arithmetic and dependency graph) — not the whole engine.
- **What to do:** do not cite the mutation score as evidence about the CPM passes or
  Monte Carlo, including once the report-only run exists. For those, rely on the conformance suite and the reproducible README
  values described above, and run the published package against your own schedules.
- **Tracked:** the passes floor and the remaining `engine/` modules are phase-2 scope on
  [#5377](https://gitlab.com/trueppm/trueppm/-/issues/5377).

## Reporting a new one

If you hit something that is not on this page, the user menu and the ⌘K palette both
have a **Report a bug** entry that opens the tracker with your version, edition,
build SHA, and current route already filled in. It is a link, not a beacon — nothing
is transmitted by rendering it, and you can read and edit the context before
submitting.

:::note[Ships in 0.5]
If the problem is with the install (slow, stuck, or odd after an upgrade), a workspace operator
will be able to attach a [diagnostics file](/administration/diagnostics/).
:::

### How to report a scheduling bug

:::note[Ships in 0.5]
The schedule export below, including the **Diagnostics** button in project settings,
ships in 0.5. On 0.4, describe the dates you expected and
the dates you got, and list the tasks and dependencies involved.
:::

If a date looks wrong, attach the project's **schedule export** to the issue. It turns
"a date looks wrong" into a file a maintainer can run.

1. You need the **Scheduler** role or higher on the project.
2. Open the project's **Settings**, choose **Diagnostics**, and select
   **Download schedule file**. Your browser saves a file named
   `trueppm-schedule-<id>.json`. If the engine is busy or you have exported too often
   in a short time, the page tells you how long to wait before you try again.
3. Attach that file to the issue.

To script the download instead, call the [export endpoint](/api/reference/projects/#schedule-export-for-a-bug-report)
with an API token.

The file's `engine_input` key holds the input the scheduling engine reads: task
durations, dependencies, calendars, actuals and the data date. That key, not the whole
file, is the JSON that `trueppm_scheduler.Project.from_json` loads. The project is
renamed `redacted` and each
task `task-1`, `task-2` and so on. Task notes, assignees and attachments are never in
the file, and neither is the team's velocity: past sprint points, sprint length and
task story points are left empty, since the dates do not depend on them. Task and
project ids stay in, so you can say which task looks wrong.

The file does include your calendars' non-working date ranges, real schedule dates
(including sprint start dates used as planned starts), task progress and three-point
estimates. Open the file and check it before you attach it.

A single-project export does not include cross-project dependencies, so a date that a
program-wide schedule computed from another project may not reproduce from the file. From
0.5, the date an accepted dependency imposes will be in the file, as a start constraint on
the task or as a one-day task linked to it, without the other project's name. If such a dependency
cannot be scheduled, the file will leave them all out and set `external_links_omitted` to `true`. Say so in the issue if the task depends on
work in another project.

The file also has a `verdict`: the result of the
[scheduler self-check](/administration/observability/#scheduler-self-check) on this
schedule, and the engine version. A check marked `fail` points at the likely bug.

---

**Maintainers:** every issue linked from this page carries a comment pointing back
here. When you close one, update this page in the same merge request — remove the
entry, or move it to the roadmap as shipped.
