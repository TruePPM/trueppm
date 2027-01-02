---
title: Connect your MCP client
description: Wire Claude Desktop, Cursor, or Zed to your self-hosted TruePPM MCP server — mint a read-only token, drop in the config snippet, and ask your assistant real questions of the live schedule.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
Tools marked as planned for 0.5 on this page are not in the current release. It ships the 19 read-only tools listed without that mark.
:::

This page is the client-side companion to the
[MCP server feature overview](/features/mcp-server/): how to connect the three
MCP clients most self-hosters reach for — **Claude Desktop, Cursor, and Zed** —
to your own TruePPM instance. Each connects the same way: it spawns
`trueppm-mcp` as a local subprocess (stdio) and passes your instance URL and a
read-only token through the environment. Pick your client below, paste the
snippet, restart, and ask.

For the operator's reference — transports, Docker, and the security posture —
see the [MCP server administration guide](/administration/mcp-server/).

## Step 1 — Mint a read-only token

The server authenticates with a **personal access token** (`tppm_<64-hex>`)
carrying the **`mcp:read` scope**. The read surface accepts only owner-scoped
(personal) tokens — so the credential acts as *you* and reads only what your role
permits, never beyond it. The project and program **Settings → Integrations**
pages mint inbound-sync tokens and do not offer this scope; asking for it there
is a `400` naming this path instead. From 0.5 those pages will also offer
**"Read-only (reports and dashboards)"** (`api:read`), for one project or program.
MCP refuses it too. See
[Read-only tokens](/api/reference/authentication/#read-only-project-and-program-tokens-apiread).

1. Open **Personal Settings → API tokens → Create token**.
2. Choose the **"Read-only for AI assistants"** scope (`mcp:read`) and **set an
   expiry** (required for `mcp:read`). This grants safe-method (`GET`) access
   only and is rejected at every write path, so it is the correct least-privilege
   credential for an assistant — and it cannot outlive its expiry.
3. The reveal dialog shows the raw token **once** — copy it immediately. Only its
   SHA-256 digest is stored server-side, so a lost token cannot be recovered,
   only revoked and re-minted.

The token acts as you and can read only what your own role permits across the
projects and programs you belong to. The reveal dialog also offers the two steps
below in copy-paste form — the `pip install trueppm-mcp` command and a
`claude_desktop_config.json` snippet built from the token — so if you use Claude
Desktop, that is the fastest path and you can skip the manual assembly.

:::caution
Treat the token like a password. Anyone holding it can read everything your role
can read. Pass it through your client's `env` block or a secret store — never
commit it to a shared config file.
:::

## Step 2 — Add the server to your client

Every snippet below points `trueppm-mcp` at your instance with two environment
variables:

| Variable | Description |
|----------|-------------|
| `TRUEPPM_API_URL` | Base URL of your instance, e.g. `https://ppm.example.com`. The `/api/v1` suffix is appended automatically if you omit it. |
| `TRUEPPM_API_TOKEN` | The `tppm_<64-hex>` token from Step 1, with the `mcp:read` scope. |

Install the server first (or use the [Docker image](/administration/mcp-server/#docker)):

```bash
pip install trueppm-mcp        # or: uv tool install trueppm-mcp
```

:::note[Not using a Python client?]
The package is Python, but the protocol is not. For a TypeScript, Go, or Rust
agent, see the [raw HTTP quickstart](/administration/mcp-server/#quickstart-for-non-python-clients-raw-http)
— a worked `curl` transcript that connects, lists tools, calls a read tool, and
reads the `why` provenance block off the response.
:::

### Claude Desktop

Edit `claude_desktop_config.json` (Claude Desktop → Settings → Developer → Edit
Config) and add a `trueppm` entry under `mcpServers`:

```json
{
  "mcpServers": {
    "trueppm": {
      "command": "trueppm-mcp",
      "env": {
        "TRUEPPM_API_URL": "https://ppm.example.com",
        "TRUEPPM_API_TOKEN": "tppm_your_token_here"
      }
    }
  }
}
```

Restart Claude Desktop; it spawns `trueppm-mcp` on demand and the TruePPM tools
appear in the tools menu.

### Cursor

Create or edit `~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (per project).
Cursor uses the same `mcpServers` shape as Claude Desktop:

```json
{
  "mcpServers": {
    "trueppm": {
      "command": "trueppm-mcp",
      "env": {
        "TRUEPPM_API_URL": "https://ppm.example.com",
        "TRUEPPM_API_TOKEN": "tppm_your_token_here"
      }
    }
  }
}
```

Reload Cursor, then confirm the server shows as connected under **Settings →
MCP**.

### Zed

Add a custom context server to Zed's `settings.json` (Zed → Settings, or
`cmd`/`ctrl` + `,`):

```json
{
  "context_servers": {
    "trueppm": {
      "source": "custom",
      "command": "trueppm-mcp",
      "args": [],
      "env": {
        "TRUEPPM_API_URL": "https://ppm.example.com",
        "TRUEPPM_API_TOKEN": "tppm_your_token_here"
      }
    }
  }
}
```

Zed launches the server for the Agent Panel; the TruePPM tools become available
to the assistant there.

## Step 3 — Verify the connection

Ask your assistant to run the `whoami` tool (or just ask "who am I in TruePPM?").
It returns the identity behind your token — a quick confirmation that the URL,
token, and scope are all correct. On startup the server also calls
`GET /api/v1/auth/me/` once, so a bad token fails the launch immediately with a
clear message rather than letting every later query fail.

## What you can ask

The server exposes **19 read-only tools** (thirty-one more are planned for 0.5: `get_project_cost`, `get_schedule_driving_chain`, `get_task_classification`, `get_unscheduled`, `get_project_history`, `get_project_views`, `get_workspace_capabilities`, `list_dependencies`, `list_baselines`, `get_changeset`, `list_baseline_decisions`, `list_project_decisions`, `list_phases`, `list_calendars`, `get_baseline_variance`, `get_baseline_comparison`, `get_schedule_whatif`, `get_sprint_commitment_status`, `get_sprint_scope_changes`, `get_sprint_velocity`, `get_sprint_burndown`, `get_resource_allocation`, `get_resource_contention`, `get_resource_utilization`, `get_allocation_check`, `resolve_reference`, `list_my_assets`, `list_my_time_entries`, `list_my_time_entry_changes`, `list_status_updates`, and `list_program_status_updates`), each mapping to one existing REST
endpoint and returning only what your role permits:

- **Projects & programs** — `list_projects`, `get_project`, `list_programs`,
  `get_program_health` (single-program only; cross-program rollups are Enterprise),
  `list_program_backlog`. Planned for 0.5: `list_status_updates` and
  `list_program_status_updates` (the project manager's posted status reports).
- **Tasks & work** — `list_tasks` (filterable by status, sprint,
  criticality, and type; from 0.5 also by text, owner, label, overdue, epic, and blocked), `get_task`, `get_board_state`,
  `list_my_work`. Planned for 0.5: `list_my_assets` (the files and links on your
  assigned tasks), `list_my_time_entries` (the time you logged, and whether the
  week is submitted) and `list_my_time_entry_changes` (what you changed or deleted in it).
- **Planned for 0.5: schedule structure** — `list_dependencies`, `list_baselines`, `list_phases`,
  `list_calendars`, `get_baseline_variance` (variance against a baseline),
  `get_baseline_comparison` (one baseline against another), and `get_project_history` (who changed the project's own fields, and when).
- **Schedule & risk** — `get_schedule_summary`, `get_monte_carlo_forecast`
  (latest persisted run; read-only, never triggers a new simulation),
  `get_release_forecast`, `whatif`
  (perturb one task's duration and recompute CPM + Monte Carlo in memory —
  persists nothing — for "what breaks if this task slips?"),
  `get_schedule_derivation` (the server-computed *why* behind a CPM value or Monte
  Carlo percentile — the driving constraint, lag, and calendar contribution),
  `list_risks`. Planned for 0.5: `get_schedule_whatif` (what a set of proposed
  task moves would cause, without saving anything) and `get_unscheduled` (tasks
  with no planned start, split by what each is waiting for).
- **Cost** — `get_project_cost` (planned for 0.5; project Admins and Owners only,
  anyone else gets a structured `cost_restricted` result with no figures).
- **Sprints** — `list_sprints`, `get_sprint` (aggregates and health bands only), `get_sprint_close_request` (why a sprint asked to close is still open). Planned for 0.5: `get_sprint_velocity` (the team's velocity trend and forecast range, suppressed unless the team's velocity audience includes you), `get_sprint_burndown`, `get_sprint_commitment_status` (committed tasks at risk of missing the sprint end, and scope changes awaiting a decision), `get_sprint_scope_changes` (the full scope-change trail, removals included), and `list_project_decisions` (what the team decided, and why).
- **Identity and references** — `whoami`. Planned for 0.5: `resolve_reference`
  (turns a key or citation such as `PLAT-T-10` into the UUIDs the other tools take).

For the full per-tool argument reference and example prompts, see the
[MCP server feature page](/features/mcp-server/#what-it-can-answer).

Some questions to try once connected:

- "Which of my projects are behind their P80 forecast?"
- "Show me the critical path for the Apollo project."
- "What's on my plate this sprint?"
- "Which PRs and docs are on my tasks?" (from 0.5)
- "List the open high-impact risks for the Mercury program."

## Troubleshooting

| Symptom | Likely cause |
|---------|--------------|
| Client reports the server exited immediately | `TRUEPPM_API_URL` or `TRUEPPM_API_TOKEN` is unset or blank. Check the `env` block. |
| Launch fails with "the TruePPM API rejected the configured token (HTTP 401)" | The token is missing, malformed, or revoked. Mint a fresh `mcp:read` token. |
| A tool returns a 404 for something you expect to see | Your role on that project or program does not permit reading it — 404 is the deliberate existence oracle, identical to the web client. |
| The `trueppm-mcp` command is not found | The install landed outside your client's `PATH`. Use an absolute path in `command`, or point it at the [Docker image](/administration/mcp-server/#docker). |
