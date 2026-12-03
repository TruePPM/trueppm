---
title: Workspace areas
documentedFor: "0.5"
description: Turn whole areas of TruePPM (Agile, Resources, Time & cost, Agents) off for everyone in the workspace, and what each switch does and does not do.
---

:::note[Ships in 0.5]
Workspace area switches ship in 0.5. In the current release every area is always
on, and the only workspace-wide agent control is `mcp_enabled` on
`PATCH /api/v1/workspace/` (see [MCP server](/administration/mcp-server/)).
:::

A workspace Admin can turn off a whole area of TruePPM for everyone. Use it when
your teams do not work a certain way, for example a team that never runs sprints.
Every area is on by default, so an upgraded install looks the same until an Admin
changes something.

## The four areas

| Area | Key | What turning it off does |
|---|---|---|
| Agile | `agile` | Hides Backlog, Sprints and Board in every project. |
| Resources | `resources` | Hides the Team (resources) view in every project. |
| Time & cost | `time_cost` | Hides time and cost surfaces. |
| Agents | `agents` | **Refuses every MCP token.** This is the existing `mcp_enabled` switch. |

## Hidden is not the same as blocked

Agile, Resources and Time & cost only **hide** an area. They are not access control:

- Roles still decide who can do what. Turning an area off never removes a permission.
- The area's data is kept. Turning it back on brings everything back.
- The area's API keeps working. Integrations and scripts that read or write sprints,
  resources or time entries are not affected.
- A link into an off area opens a page that says the area is off and why. It never
  shows a blank page or a 404.

Agents is different. It is enforced by the server: while it is off, every MCP token is
refused, including a person's own `mcp:read` token. That stays true until agent actor
kinds arrive (#1063). People signed in to the web app are not affected.

## Who can change a switch

- Only a workspace **Admin** or **Owner**.
- Only from a signed-in session. An API token of any scope is refused with `403`, and
  the refusal is recorded in the agent action log. A token that could turn Agents back
  on would unlock itself, so a person has to make this change.
- Turning **Agile** off while any sprint is active needs a typed confirmation: send
  `confirm_text` set to the workspace's exact name. Without it the server answers
  `400` with `code: "confirm_required"` and `active_sprint_count`.

Each change writes a `workspace_capability_changed` entry to the
[audit log](/administration/audit-log/), with the area, the new value and an optional
reason.

## API

`GET /api/v1/workspace/` returns `capabilities`, one entry per area:

```json
{
  "capabilities": [
    {"key": "agile", "enabled": false, "enforced": false,
     "changed_by": "pat", "changed_at": "2026-12-03T10:00:00Z"},
    {"key": "resources", "enabled": true, "enforced": false,
     "changed_by": null, "changed_at": null},
    {"key": "time_cost", "enabled": true, "enforced": false,
     "changed_by": null, "changed_at": null},
    {"key": "agents", "enabled": true, "enforced": true,
     "changed_by": null, "changed_at": null}
  ]
}
```

Every workspace member can read it. To change a switch, `PATCH /api/v1/workspace/`
with `agile_enabled`, `resources_enabled`, `time_cost_enabled` or `mcp_enabled`, plus
an optional `capability_reason`.

`GET /api/v1/projects/{id}/views/` reports each view owned by an off area as
`source: "capability"` and `binding: "enforced"`. A person's own "show this view"
setting cannot override it.

MCP clients read the same switches with the `get_workspace_capabilities` tool.
