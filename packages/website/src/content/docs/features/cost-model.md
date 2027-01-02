---
title: Cost model
description: Give a project a budget and each resource an hourly rate, and TruePPM computes actual cost from logged time, earned value, cost variance, and budget utilization.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
Everything on this page ships in 0.5. In the current release there is no budget on a project and no rate on a resource. The program rollup's **Cost variance** and **Budget utilization** KPIs are locked with the reason "needs project cost data", and the **Budget-weighted** aggregation policy always falls back to the average.
:::

This page is for project managers who need to know what a project has cost so far and whether it is running over budget, and for workspace admins who set the rates that cost is computed from.

TruePPM computes cost from data you already keep:

- the **budget** you set on a project,
- the **hourly rate** on each resource, and
- the **time entries** people log against the project's tasks.

Nothing is entered twice. A contributor logs time the way they always have, and the cost follows from it.

When 0.5 lands, rates are set in **People › Rates** (in the [new layout](/features/interface/#the-new-layout-shell-v2)) or through the API. The budget is set in [Project settings › Budget](#set-a-budget) and the currency through the API. The [project Overview](/features/project-overview/#p80-cost-beside-the-p80-date) shows the P80 cost beside the P80 date, and the program overview shows the rolled-up cost KPIs.

## The three inputs

| Input | Where it lives | Who can set it | Who can see it |
|---|---|---|---|
| **Budget** (budget at completion, BAC) | Project | Project Manager (project Admin) or Owner | Project Manager or Owner |
| **Expenses** (non-labor spend) | Project | Project Manager or Owner | Amounts: Project Manager or Owner. Everyone else on the project sees that an expense exists, but not its amount or note |
| **Hourly rate** | Resource | Workspace Admin or Owner, or a [Rate editor](#rate-editors) | Workspace Admin or Owner, or a Rate editor. A Project Manager also sees the rate of each person who logged time on their project, in that project's cost breakdown. |
| **Currency** | Workspace settings | Workspace Admin or Owner | Everyone |

A rate is a stand-in for what a person costs the organization, so it is **never** shown to a Member or a Viewer. That holds everywhere a rate could travel: the Directory, the project roster, the project's activity history, exports, share links, agent (MCP) reads, and the program rollup. Cost figures are kept from a Member or a Viewer in the same places, with one exception that a Project Manager chooses: a share link made while [Show cost on share links](#show-cost-on-share-links) is on shows rounded project totals to anyone who opens it, a Member or a Viewer included. It never shows a rate. In the program rollup, the cost KPIs show a number only to someone who is Program Manager or Owner on the program **and** Project Manager or Owner on every project in it. Everyone else sees **Restricted to managers of every project**.

### Set a budget

Open the project's **Settings › Budget**. The page is in both the new and the previous layout.

1. Type the total planned cost in **Budget**, without commas. Leave it empty for no budget. It is one number for the whole project: it is not split by month or by task.
2. Press **Save changes**.

Next to it the page shows three things you cannot change there: **Actual cost** (labor plus expenses to date, or the reason it cannot be computed), the workspace **Currency**, and **Who sees cost** (Project Managers and the Owner of the project). A workspace admin with no role on the project sees none of these amounts, only who to ask.

Share links carry no budget and no cost unless you turn on **Show cost on share links** (below).

#### Show cost on share links

A [status-update share link](/features/status-updates/#sharing-one-update-from-the-history) opens without signing in, so it shows no cost by default. To include it, turn on **Show cost on share links** in **Settings › Budget** and press **Save changes**, then make the link. Only a signed-in Project Manager or the Owner can change the setting. An API token cannot.

The page then shows the budget, the actual cost, the P80 cost and when they were computed. It never shows a person, a rate or hours.

- **Rounded.** Actual cost and P80 cost are rounded to two significant digits: 28,725 shows as 29,000. The budget shows as you entered it.
- **Taken when you make the link.** The figures do not change afterwards.
- **Left out** when the server cannot compute the project's cost, or when too few people account for it. All three of these must hold, counting labor only (expenses do not help):
  - at least three people have time with a rate above zero;
  - no one person accounts for more than 50% of the labor cost;
  - no two people together account for more than 80% of it.
- **P80 cost can be left out on its own.** The page then says **Not shown** beside it and gives no reason. It also contains work still to do, so the same three limits apply to the remaining labor in the simulation. That labor differs from one simulated schedule to the next, so the limits must hold in every one of them: each is tested with the largest people at the most the simulation can price for them and everyone else at the least. A task is never priced below its planned duration, even when its estimates are lower, and progress comes off in whole days, as it does in the schedule. P80 cost is left out too when the simulation sizes any assigned work from the team's velocity, and until you run a new simulation if the last one was recorded before these limits existed.
- **Not a guarantee.** The limits and the rounding make a person's rate hard to work out from a total. They do not make it impossible: someone who knows a person's hours, or what others are paid, can still narrow it down. Leave the setting off if that matters on your project.
- **Turning it on** affects only links you make from then on.
- **Turning it off** removes cost from every existing link at once, and turning it on again does not bring it back. A page someone already has open keeps what it shows until they reload it.

Board and schedule links never show cost. Each change of the setting is recorded in the project's history with who made it. In the API it is `show_cost_on_share_links` on `PATCH /api/v1/projects/{id}/`.

### One rate per resource, no history

Each resource has **one current rate**. There is no rate history, and no rate takes effect from a date. Actual cost is always computed at the rate as it is now, so **changing a rate re-costs every hour that resource has ever logged**, including last month's.

That is deliberate, and it is why every rate change goes through a preview first (see [Changing a rate](#changing-a-rate)). Date-effective rate cards, where a new rate applies only from a given date, are an enterprise-edition feature.

:::note[Ships in 0.5]
The screens that show cost will say this beside the figures: **Priced at current rates, including past hours.** A [P50 or P80 cost](#p50-and-p80-cost) keeps the rates from when its forecast ran, and the project Overview says so too. A [status-update link that shows cost](#show-cost-on-share-links) says its actual cost uses the rates from when the link was made.
:::

A rate of `0` is a real rate, for a volunteer or a donated resource, and counts as set. A resource with **no** rate is unrated.

Rates belong to resources, not user accounts, and only people have one: a resource marked as an AI agent, machine or crew takes no rate. Only people log time, so only people produce labor cost. Spend that is not someone's time, such as equipment rental, cloud bills and agent token bills, is recorded as an [expense](#expenses).

### One currency, no conversion

All amounts are in the workspace currency. Set it with the `currency` field on `PATCH /api/v1/workspace/` (workspace admins), as a three-letter ISO 4217 code, for example `USD`, `EUR` or `GBP`. The default is `USD`. It is a label, not a converter: changing it re-labels every existing amount and converts nothing.

## How cost is computed

| Figure | Formula |
|---|---|
| **Labor cost** (`actual`) | For each person who logged time on the project: hours × the current hourly rate of their resource, summed |
| **Actual cost (AC)** (`actual_cost`) | Labor cost + expenses to date. Every figure below uses this |
| **Percent complete** | Each task's percent complete weighted by its duration: Σ(percent × duration) ÷ Σ(duration), over the project's leaf tasks (see [What earned value means](#what-earned-value-means)) |
| **Earned value (EV)** | budget × percent complete ÷ 100 |
| **Cost variance (CV)** | EV − AC. **Negative means over budget** |
| **Budget utilization** | AC ÷ budget. `1.0` (100 %) means the whole budget has been spent |

### What earned value means

Earned value is the share of the budget that the work done so far is worth, if the budget is spread over the work in proportion to each task's duration. A 100-day task counts 100 times as much as a 1-day task. For example, with a budget of 10,000, a 1-day task at 100 % and a 100-day task at 0 % give a percent complete of 100 ÷ 101 = 0.99 %, so EV is 99. A plain average of the two percents would say 50 %, and EV would be 5,000.

Only **leaf tasks** count: the scheduled work the project is made of.

- **Phases are left out.** A phase's percent complete is a rollup of its children, so counting it would count the same work twice. Only children that are scheduled work make a task a phase: a task whose only children are backlog items or epics still counts as a leaf task.
- **Subtasks are left out** as tasks of their own. Their work is inside the duration of the task they belong to, and that task counts at the percent complete its subtasks roll up to: the figure the task shows, counting only its subtasks, not backlog or epic items filed under it, and not a percent stored on it earlier. A task with a backlog item under it can therefore show a different percent from the one earned value uses.
- **Backlog items, epics and recurring tasks are left out**, the same set the schedule leaves out.
- **Milestones and other zero-duration tasks add nothing.** They plan no work, so they carry no share of the budget. Reaching a milestone earns nothing beyond the work that led to it.

What earned value does **not** mean:

- **It is not measured output.** It uses the percent complete people enter on tasks. If a percent is optimistic, EV is too.
- **It is not the percent complete on the project list.** That figure is a plain average of every task's percent, so the two can differ.
- **It does not use a baseline.** Durations are the current ones, so re-estimating a task re-weights it, and EV can change with no work done. Budget is not allocated to individual tasks either: each task's share is its duration.

When the project's leaf tasks have no duration in total (the project has no leaf tasks, or only milestones), there is nothing to weight by. Earned value, cost variance and the forecasts then report `no_planned_duration` instead of a number. Budget utilization does not need earned value, so it still computes.

### Forecast measures

:::note[Ships in 0.5]
The forecast measures and the `provenance` block described here ship in 0.5, like the rest of this page.
:::

From the same inputs the cost breakdown also reports the standard earned value forecasts. These are the commonly published definitions, and they have not yet been confirmed against the PMI Practice Standard for EVM; the forecast uses the **typical variance** method, which assumes the cost efficiency so far continues for the rest of the work.

| Figure | Formula | Reads as |
|---|---|---|
| **Cost performance index (CPI)** | EV ÷ AC | Above `1.0`, the work done cost less than budgeted |
| **Estimate at completion (EAC)** | budget ÷ CPI | Forecast total cost at the current efficiency |
| **Estimate to complete (ETC)** | EAC − AC | Forecast cost of the remaining work |
| **Variance at completion (VAC)** | budget − EAC | Negative means a forecast overrun |
| **To-complete performance index (TCPI)** | (budget − EV) ÷ (budget − AC) | The efficiency the remaining work needs to finish exactly on budget |

**Budget utilization is not CPI.** Utilization (AC ÷ budget) says how much of the budget is spent; CPI says how much work that money bought. The `budget` field is the budget at completion (BAC), the total planned cost, not the money remaining. At program level, utilization is total actual cost ÷ total budget, a ratio of sums, not an average of project ratios.

A forecast is never shown as `0` or infinity when it cannot be computed. It reports `available: false` with a reason:

| Reason | Applies to | Why |
|---|---|---|
| `no_budget`, `missing_rates`, `no_planned_duration` | all | Same as the other figures |
| `no_actual_cost` | CPI, EAC, ETC, VAC | No cost yet, so CPI (EV ÷ AC) is undefined |
| `no_earned_value` | EAC, ETC, VAC | Cost with no progress gives CPI 0, so EAC would be infinite |
| `budget_exhausted` | TCPI | Actual cost has reached the budget, so the denominator is 0 |

The `provenance` block names what computed each figure: the computing function, a contract version (`2` since expenses joined actual cost), where expense amounts come from (computed occurrences in the workspace currency, soft-deleted expenses excluded), the rate source (the resource's **current** rate, with no rate history, so a rate change re-costs past hours and `as_of` is the only datum saying when a figure was true), the percent-complete basis (each leaf task's percent complete weighted by its **current duration**, with phases, subtasks and zero-duration tasks left out), the EAC method, and for each figure whether it was `computed` or `restricted` with its reason. Rate-change history is not recorded, by design: a resource has one current rate (see [One rate per resource, no history](#one-rate-per-resource-no-history)). The program rollup's cost KPIs do not carry this block: they already report `available`/`reason` per KPI with the missing-budget and missing-rate counts, and their inputs are the per-project figures described here.

Example: a project has a budget of 10,000 and three 1-day tasks at 50 %, 100 % and 0 %, so it is 50 % complete and EV is 5,000. Two people have logged 11.5 h at 100/h and 0.75 h at 80.50/h, so AC is 1,150.00 + 60.38 = 1,210.38. CV is 5,000 − 1,210.38 = **3,789.62** (under budget), and utilization is **12 %**.

Each line is rounded to the cent and the lines are then added together, so the breakdown always adds up to the total.

What counts as actual cost:

- **Only time logged on this project's tasks.** Time a person logs on another project belongs to that project.
- **Only task work is cost.** Holidays are calendar exceptions, not time entries. PTO, admin, and training time can be logged as time entries with that category, and is recorded but never costed; only entries in the default task-work category count.
- **Time read from Jira is not cost.** From 0.5 a person can have [their own Jira worklogs](/features/connected-accounts/#read-the-time-you-log-in-jira) read into their timesheet. Those hours will not count here, so a project whose team logs time only in Jira will show an actual cost that is too low.
- **A running timer is not cost** until it is stopped and becomes a time entry.
- **Deleted time entries do not count.** Time logged on a task that was later deleted still counts, because the money was spent.
- **A deactivated resource still prices its past hours.** Off-boarding someone does not erase what their work cost.

When a person has more than one resource, TruePPM uses the one on the project's team roster. When a person's account is not linked to any resource, TruePPM uses a resource with no linked account and the same email address.

Linking or unlinking a resource's account in **People › Directory** changes which resource prices that person's hours, and cost is computed live, so a link can re-cost their past hours.

## When a figure cannot be computed

A cost figure that is missing an input says which input is missing instead of showing a misleading number.

| What you see | Why | What to do |
|---|---|---|
| **N projects have no budget** | A project, or one of the program's projects, has no budget, or a budget of 0 | A Project Manager sets it in [Project settings › Budget](#set-a-budget), or with `PATCH /api/v1/projects/{id}/` (`budget`) |
| **N people have no rate** | Someone who logged time on the project, or who is assigned to one of its tasks, has no rate. Their hours cannot be priced | A workspace admin or a [Rate editor](#rate-editors) sets each person's rate in [People › Rates](#people--rates), or with `POST /api/v1/resources/{id}/rate/`. A workspace admin can rate a deactivated resource too. If the person has **no resource at all** (their entry in the breakdown has no `resource_id`), first create one with their email address (`POST /api/v1/resources/`), then rate it. TruePPM matches a resource with no linked account to the person by email |
| **No task durations** (`no_planned_duration`) | The project has no leaf tasks, or only milestones and other zero-duration tasks, so earned value has nothing to weight by. Cost variance and the forecasts are unavailable; budget utilization still computes. In the program rollup, cost variance leaves the project out of its total and counts it as not yet scheduled | Add the project's tasks with their durations |
| **Restricted to managers of every project** | You are not Program Manager or above on the program, or not Project Manager or above on every project in it | See [Who sees program cost](#who-sees-program-cost) |

## Who sees program cost

The program rollup shows cost only to someone who is **Program Manager** or **Program Admin** on the program **and** **Project Manager** or **Project Admin** on every project in it. This is deliberate: a budget-weighted total reveals how the project budgets compare, so there is no separate role that sees program totals without project access.

That includes a PMO: TruePPM has no PMO role. A PMO lead gets program cost the same way anyone else does, by holding **Program Manager** or **Program Admin** on the program and **Project Manager** or **Project Admin** on every project in it. It is not a read-only grant: on each of those projects it also allows changing the plan, the budget and the expenses, and it shows each person's rate.

When cost is restricted, the program overview says why and how to get access:

- Ask the **Project Admin** of each project in the program to make you a **Project Manager** on it.
- If you are not yet a Program Manager, ask a **Program Admin** for that role.

A Project Manager on a project also sees that project's rates per person in its cost breakdown, so the grant is more than the totals. The restricted message never names which project is missing and shows no amount.

Actual cost is still shown while rates are missing, but it covers only the priced hours. The cost breakdown lists the unpriced hours and names the people who have no rate.

## The project cost breakdown

Project Managers can read a project's cost at `GET /api/v1/projects/{id}/cost/`. The response returns:

- the budget, actual cost, percent complete and earned value
- cost variance, budget utilization, CPI, EAC, ETC, VAC and TCPI, each with a reason when it cannot be computed
- a `provenance` block naming the inputs and method behind each figure
- `p50_cost` and `p80_cost`, the cost percentiles from the latest recorded Monte Carlo run (see [P50 and P80 cost](#p50-and-p80-cost))
- `cost_computable`, which is false when anyone in scope has no rate, `missing_rate_count`, and `cost_people_count` (how many people are in scope, so you can say "9 of 12 have no rate")
- the people with no rate
- logged, priced and unpriced hours
- one line per person: job role, hours, rate and cost
- `by_role`: the same labor cost grouped by job role, with people, hours, unpriced hours and cost
- `p80_cost_vs_budget`: P80 cost − budget, where a positive value is past budget, or a reason (`no_budget`, `missing_rates` or `no_simulation`)
- `expenses_to_date`, `expenses_at_completion` and `actual_cost` (see [Expenses](#expenses)); add `?explain=1` to also get `expense_occurrences`, the dated amounts behind the two expense totals
- a one-sentence definition of every figure

Amounts are decimal strings in the workspace currency.

:::caution[A role with one person shows that person's rate]
When a `by_role` line covers one person, its amount divided by its priced hours is that person's hourly rate. Check the people count on each line before you pass a cost-by-role breakdown to anyone who may not see rates.
:::

## P50 and P80 cost

A [Monte Carlo](/features/monte-carlo/) run also prices every simulated schedule, so the P80 cost sits beside the P80 date and both come from the same runs. Neither includes the risk register. The cost breakdown reports them as `p50_cost` and `p80_cost`:

- **P80 cost**: 80% of the simulated schedules finish at or below this cost: actual to date + remaining assigned hours x each person's current rate. P50 is the same at 50%.
- **Actual to date** is `actual_cost`: labor plus the [expenses](#expenses) dated today or earlier. Expenses are a fixed addition to every run and are not simulated. An expense dated after today is not in P50 or P80 cost until its date; `expenses_at_completion` shows the full amount.
- A task's remaining hours in a run are its remaining working days in that run x 8 hours, or the project calendar's hours per day, x the assignment's units. Completed tasks are not priced again; their cost is already in the actual.
- A story forecast from velocity is priced by the share of sprint capacity it claims in that run, not by how long it waits for the team: three 20-point stories on a 20-point team finish one, two and three sprints out, but each is priced as one sprint of work. A partly done story is priced on its remaining points only. When velocity varies from sprint to sprint, the order stories are served in decides which sprints each one claims, so stories with different rates can total a different cost under a different order, although the claimed days in each run add up the same. Pricing also ignores the planned-duration floor the dates take: a lone 20-point story on a 20-point team can be scheduled as 30 days and priced as 10.
- Each figure carries `as_of`, when that run was recorded, and `n_simulations`, how many schedules it is taken over. Rates have no history, so a rate change shows up from the next run.
- A run records a cost only when a Scheduler or above starts it, as with [forecast history](/features/monte-carlo/#forecast-history). A Member's run records none. Until a run records one, each figure says `no_simulation`.
- Each figure also carries `actual_to_date`, the actual cost that run started from, and `stale`, which is true when today's `actual_cost` differs or a newer run recorded no cost. The percentiles are never adjusted after the run, so a stale P80 cost can be lower than today's actual. Run the simulation again to refresh it. `stale` compares actual cost only: a change to assignments, units or estimates does not set it.
- A run whose cost inputs are invalid (for example negative units written directly to the database) still returns its dates but records no cost, so the figures stay those of the last run that did, with its `as_of`, and are marked `stale`.
- When anyone in scope had no rate at the run, or has none now, each figure says `missing_rates` and gives no number. Pricing everyone else would understate every percentile. The date percentiles are not affected.
- Non-human resources are not priced in 0.5.

The Monte Carlo forecast response itself does not include cost, because any project member can read the forecast and cost is restricted to Project Managers.

## Changing a rate

### People › Rates

In the [new layout](/features/interface/#the-new-layout-shell-v2), workspace admins and [Rate editors](#rate-editors) get a **Rates** tab in **People**. It lists everyone in the [Directory](/features/resources/#the-directory) with their one current rate.

1. Select a rate, or **Add rate** for someone who has none.
2. Type the hourly amount. Before you can save, the page says what the change does, for example: "Saving costs all 312 of Diego's logged hours at $118.00/h, past and future. Adds $36,816.00 to cost to date. 8 in the Directory will still have no rate." The amounts come from the server, from the same calculation that saves the rate.
3. Select **Save rate**. To remove a rate, clear the box and save.

A rate has no start date. A new rate re-prices hours already logged, in any period.

- **Missing rate · N** shows only the people with no rate.
- In 0.5, **Search by name** and the **Job role** filter will narrow the list, and combine with **Missing rate**. **No role set** finds people without a job role.

:::note[Ships in 0.5]
The name search and job role filter ship in 0.5.
:::

- **Priced hours** says how many of the workspace's logged project hours have a rate. The rest are in no cost figure.
- **Show deactivated** (workspace admins only) adds deactivated people, whose past hours still need a rate.

On a phone, selecting a rate opens it in a sheet. Granting Rate editor is done on a desktop; the phone offers a link to copy.

In 0.5 the person's **Directory** record will show the same rate, read-only, as **Hourly rate** (or **No rate**) to workspace admins and Rate editors; nobody else will see the field, and no project Team screen shows it. **Edit in Rates** on the record will open this tab at that person. In the previous layout the record shows the rate with no link.

:::note[Ships in 0.5]
The rate on the Directory record ships in 0.5.
:::

If you are neither a workspace admin nor a Rate editor, the tab is not shown. A Project Manager sees the rates of people who logged time on their project in [that project's cost breakdown](#the-project-cost-breakdown), and nowhere else.

### Through the API

Workspace admins set rates with `POST /api/v1/resources/{id}/rate/`, with a body of `{"cost_rate": "85.00", "dry_run": true}`. The same endpoint handles the preview and the save:

- with `dry_run: true` (the default), it returns what every affected project's actual cost **would** become, without saving anything;
- with `dry_run: false`, it saves the rate and returns the same shape, recomputed from the saved data.

The preview and the save use the same computation, so the numbers you approve are the numbers you get. Both return the resource's `total_hours` and `total_delta`, and `missing_rate_count_after`, the number of active resources with no rate once the change is saved. A workspace admin also gets a `projects` list, where each affected project shows its name, hours, actual cost before and after, the change, and whether its cost is computable before and after. A [Rate editor](#rate-editors) gets no `projects` list. Set `cost_rate` to `null` to clear a rate.

Saving records a **Resource rate changed** entry in the workspace audit log, with the old and new rate. Saving the rate a resource already has records nothing.

A rate can only be changed from a signed-in session, not with an API token, because a change re-costs history. Sending `cost_rate` on `PATCH /api/v1/resources/{id}/` is rejected with a pointer to this endpoint.

### Rate editors

A workspace admin can let someone set rates without making them a workspace admin, for example the resource manager who knows what each person costs. That person becomes a **Rate editor**. A workspace admin gives and takes away the grant in **People › Grants** on a desktop (in the new layout), or through the API:

- `POST /api/v1/grants/rate-editor/` with `{"user": <user id>}` gives the grant. `GET` lists grants, and `DELETE /api/v1/grants/rate-editor/{id}/` takes one away.
- Only a workspace admin, from a signed-in session, can give or take away the grant. Each change records **Rate editor granted** or **Rate editor revoked** in the workspace audit log.
- A guest cannot be given the grant: the request is refused with `400`.
- Deactivating or removing the member, changing their status to guest, or deactivating their account takes the grant away and records **Rate editor revoked**. Making them active again does not bring it back; a workspace admin has to give it again.
- A Rate editor can preview and save rates with `POST /api/v1/resources/{id}/rate/` and sees `cost_rate` in the Directory. Their rate changes are recorded under their name.
- A Rate editor's preview and save return the old and new rate, `total_hours` (this resource's logged hours across projects) and `total_delta` (the change in the cost of those hours). They have no `projects` list, so they name no project and give no project's labor cost. If the resource has logged time on one project only, the totals are that resource's figures on that project.
- `GET /api/v1/resources/rate-coverage/` gives workspace admins and Rate editors the workspace's logged, priced and unpriced project hours and the number of active resources with no rate. It names no project or person and carries no amount.
- A Rate editor's own grant (who gave it, and when) is `rate_editor_grant` on `GET /api/v1/auth/me/`. It is null for everyone else and for an API token.
- The grant gives nothing else: no budgets, no expenses, no project cost breakdown, and no project admin rights. It also does not work through an API token or the MCP server.
- In this release a grant covers every resource in the workspace. Limiting a grant to some resources comes with capacity pools.

## Expenses

An expense is money a project spends that is not someone's time: an equipment rental, a cloud bill, a software license, travel, or an agent's token bill. Expenses are added to actual cost, so earned value, cost variance, budget utilization and the forecasts include them.

| Field | Meaning |
|---|---|
| `category` | `rental`, `cloud`, `license`, `agent_tokens`, `travel` or `other`. More categories may be added later, so show an unknown one as it is |
| `kind` | `one_time` or `recurring` |
| `amount` | The amount each time it is spent, in the workspace currency. 0 or more |
| `date` | For a one-time expense: the day it is spent |
| `start`, `end`, `cadence` | For a recurring expense: it is spent on `start`, then every `weekly`, `monthly` or `quarterly` step, up to and including `end`. A monthly expense that starts on the 31st falls on the last day of shorter months |
| `task` | Optional: a task on this project the expense belongs to |
| `note` | Optional text |

Each date an expense is spent is computed when cost is read and never stored, so editing a recurring expense updates every date at once. The cost breakdown reports:

- `expenses_to_date`: everything spent on or before today. This is part of actual cost.
- `expenses_at_completion`: everything, including future dates.

### Recording an expense

Project Managers and Owners record expenses on the [project Overview](/features/project-overview/), under **Expenses**, in the [new layout](/features/interface/#the-new-layout-shell-v2).

1. Press **Add expense**.
2. Pick a category, and whether it is spent **One time** or is **Recurring**.
3. Type the amount without commas. For a recurring expense this is the amount each time.
4. Pick the date, or for a recurring expense how often it repeats and its first and last dates.
5. Optionally link a task and add a note, then press **Save expense**.

Each row has **Edit** and **Delete**. Deleting asks first, because the expense stops counting for past dates too and there is no undo. Closing the form with changes in it also asks first. On an archived project the list is read-only.

Through the API, Project Managers and Owners manage expenses at `/api/v1/projects/{id}/expenses/` (`GET`, `POST`) and `/api/v1/projects/{id}/expenses/{expense_id}/` (`GET`, `PATCH`, `DELETE`). Deleting an expense stops it counting; it is not shown again. Writing an expense needs a signed-in session: an API or agent token cannot. Members and Viewers can list expenses but get no `amount` or `note`.

## Reading cost from an MCP client

An assistant connected through the [MCP server](/features/mcp-server/) reads the same breakdown with the read-only `get_project_cost` tool. It returns the payload described above, including `definitions`, `cost_computable`, `missing_rate_count`, `cost_people_count`, `actual_cost` and the expense totals. Pass `explain` to also get `expense_occurrences`.

Below Project Manager the tool answers `cost_restricted` with a reason and no figure; it never returns a budget, rate or cost value, and it is not an error.

**Parity commitment.** Every cost figure the web app shows is reachable through an MCP tool: the project breakdown through `get_project_cost`, and the program rollup's cost KPIs through `get_program_health`, which returns the rollup, cost KPIs included. A cost figure added to the UI without an MCP route is a gap to be filed, not an accepted difference.

## In the program rollup

When cost data is complete, the program rollup's two cost KPIs compute as program **totals**:

- **Cost variance** is the sum of every project's CV, leaving out projects that are not yet scheduled (below).
- **Budget utilization** is total actual cost ÷ total budget. A large project counts in proportion to its budget; small projects do not each count equally.

Both are unavailable if **any** project in the program is missing a budget or a rate, because a partial total would understate the program. The tile names how many projects or people are missing.

A project whose leaf tasks have no duration in total has no earned value, so it has no cost variance to add. Cost variance **leaves it out** of the total and **counts** it: the tile shows the total, for example "-$1,500", with "over budget · 2 projects not yet scheduled" beneath it (`projects_without_planned_duration`). Cost variance is unavailable (`no_planned_duration`) only when **every** project in the program is in that state. Such a project's spend still counts in budget utilization, which does not need earned value.

The **Budget-weighted** aggregation policy weights each project by its budget. If any project has no budget, the rollup uses the average instead and says why. Budget weighting is applied only for someone who may see every project's budget, under the same rule as the cost KPIs, because a weighted figure reveals how the budgets compare. Everyone else sees the plain average, with a note that budget weighting is unavailable.

A project that has spent hours but has no remaining tasks has no earned value: with no leaf tasks there is nothing to weight by, so its cost variance reports `no_planned_duration` rather than a figure computed from an assumed 0 %. The program's cost variance therefore leaves that spend out and counts the project as not yet scheduled; the spend still shows in budget utilization. See [Program rollup KPIs](/features/settings/program-rollup/).

## In the weekly digest

The weekly [program-health digest](/features/notifications/#the-weekly-digests-and-their-schedule) gives each program a cost line, so a sponsor finds out about an overrun without waiting for the PM to report it. The line is a band, worked out from the program rollup's two cost KPIs:

- **over budget**: budget utilization is above 1 (100%)
- **spending ahead of progress**: cost variance is below 0, but utilization is not above 1
- **within budget**: neither

The digest shows the band only if a cost KPI is turned on for the program, and only to someone who could read the cost KPIs on the program overview: Program Manager or above on the program, and Project Manager or above on every project in it. Everyone else is told why there is no cost band. Even an allowed reader never gets an amount, a ratio or a count in the digest, because a digest can be kept and forwarded after the reader's access is gone. A program that is over budget or spending ahead of progress is listed even when its schedule is on track.

## Related

- [Timesheet](/features/timesheet/): logging the time that cost is computed from
- [Program rollup KPIs](/features/settings/program-rollup/)
