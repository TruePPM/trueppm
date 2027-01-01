---
title: For Resource Managers
description: How TruePPM helps resource managers track allocations, assign people to tasks, and plan capacity.
documentedFor: "0.5"
---

You allocate people across projects and need to spot conflicts before they become problems. TruePPM gives you per-task resource assignment within projects today, with cross-project visibility on the enterprise roadmap.

## What you get today

### See capacity before the sprint starts

The clearest thing to try is **capacity preflight**. When a sprint is activated, TruePPM checks the committed story points against the team's available hours and flags anyone who is over-allocated — *before* the sprint starts, not on day 8 when it's too late. It's the project-scoped version of the conflict warning you're really after.

### Fractional allocation and work hours

Assignments carry **fractional units and work hours**, so a person can be 60% on a task rather than simply on or off. When someone's daily load within a project crosses 100%, TruePPM flags the over-allocation automatically. From 0.5, a booking made on the Team tab will not be counted in that flag; the [booking check](/features/resources/#checking-an-allocation-before-you-save-it) and the People page count it.

### Assign people in the app — or script it

In the web app you assign people to tasks from the task drawer. If you'd rather build allocation reports the way you build spreadsheets, every resource and task-resource has a full REST endpoint. `$TOKEN` below is an API token — see [Quickstart, Route B](/getting-started/quickstart/#route-b--build-a-project-via-the-api) for how to get one:

```bash
# Assign a resource to a task
curl -s -X POST http://localhost:8000/api/v1/task-resources/ \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"task": "<task-id>", "resource": "<resource-id>"}'
```

### Real-time awareness

When a scheduler changes the plan — re-sequences tasks or adjusts durations — the schedule recalculates automatically and connected clients get a WebSocket update. You see allocation changes as they happen.

## Evaluate it yourself (~10 minutes)

:::note[Ships in 0.5]
The directions below follow the 0.5 project header, where a project's views will be tabs (**Overview**, **Plan**, **Deliver**, **Risks**, **People**) with **More** for the rest. In the current release they are in the left rail, under the **Plan**, **Deliver** and **Track** groups. To follow these directions on a hosted demo with the same layout, open [next.trueppm.com](https://next.trueppm.com), a pre-release that can change or break.
:::

**Start on the hosted demo, with nothing to install:** open [try.trueppm.com](https://try.trueppm.com) and click **Explore the demo**. You get the Atlas sample as a shared, read-only **Team Member**, with no account to create. There you can see capacity preflight (step 3, on **Platform Core**). The roster view in step 4 needs a scheduling role. Steps marked *(local install)* need your own stack, because they sign in as a named persona or change data.


Run these steps in order. The local ones start from a machine with nothing running.

1. **Start the stack and seed the demo — load a ready-made sample program with one command.** *(local install)* From your TruePPM checkout (if you have not installed yet, start with [Installation](/getting-started/installation/)):

   ```bash
   make up
   docker compose exec api python manage.py load_sample_project --with-personas
   ```

   The command prints the sample's persona logins (`atlas-alex`, `atlas-priya`, …) and their shared password when it finishes. On a local Docker stack (`DEBUG=True`) that password is `demo`; anywhere else it is `$TRUEPPM_DEMO_PASSWORD` if you set it, otherwise a random token printed once — copy it before you clear the terminal.

2. **Sign in as the resource manager.** *(local install)* Open `http://localhost:5173` and sign in as **`atlas-sam`** — Sam Okafor, Project Scheduler, seeded as **Resource Manager** on every Atlas project — the role that holds the plan and its assignments. No Atlas persona has resource manager as a job title.

3. **Open capacity preflight.** In the project header, select the **Deliver** tab, then **Sprints** (`/projects/:id/sprints`). The **capacity preflight** panel is in the top half of the metrics row's right column. It surfaces an over-allocated member before the sprint is activated — that's your core test, *catch the conflict before it's locked in*, at project scope.

4. **Look at an assignment.** *(local install)* Select the **People** tab (`/projects/:id/resources`) for the roster, then open any assigned task from the board or schedule and read its assignment in the drawer. Units and work hours are fractional, not a binary 100% / 0% — the demo seeds a 0.8 DevOps engineer, a 0.5 program manager, and a 0.2 solutions architect, so the roster is not everyone-at-100%.

Be clear-eyed about the gap. Your top two criteria — one view of a person across *all* their projects, and a pre-commit warning that fires across projects — land in **0.5**. Today the conflict check is per-project. A pre-0.5 evaluation should expect that; it's sequenced on the roadmap, not an oversight.

## Current limitations

TruePPM's resource management is single-project in scope today:

- **No cross-project view yet** — resource assignments are per-project; there is no single dashboard showing a person's load across all their projects
- **No cross-project conflict detection yet** — overlapping assignments across projects aren't flagged (planned for 0.5)

The cross-project pieces are the heart of your job, and they are prioritized on the roadmap for 0.5.

## What's coming

| Feature | Status | Edition |
|---------|--------|---------|
| Resource allocation percentages | Shipped (0.2) | Community |
| Resource view (per-project) | Planned | Community |
| Cross-project resource view (within a program) | Planned | Community |
| Cross-program resource leveling | Planned | Enterprise |
| Resource heat map (cross-portfolio) | Planned | Enterprise |
| Capacity forecasting (portfolio scope) | Planned | Enterprise |
| Conflict detection and alerts | Planned | Community |

:::note[Community vs. Enterprise]
Within a program (one or more related projects), resource management will be fully featured in the community edition — including conflict detection within the program. Cross-program and portfolio-level features (leveling across programs, org-wide heat maps, portfolio capacity forecasting) are planned for the enterprise edition.
:::

## Where to go next

- [Installation](/getting-started/installation/) — stand up an instance, or send this to whoever will
- [Quickstart](/getting-started/quickstart/) — the shortest path from install to a populated project
- [API reference](/api/reference/) — the Resources and Task-Resources endpoints
- [Resources](/features/resources/) — roster, capacity profiles, and allocation
- [RBAC model](/administration/rbac/) — editing the Directory needs the workspace Admin role
  (imports are a stated exception, bounded by per-import caps)

:::note[Ships in 0.5]
The workspace Admin requirement for editing the Directory ships in 0.5. In the current release, editing it needs the Project Manager role or above on at least one active project.
:::
