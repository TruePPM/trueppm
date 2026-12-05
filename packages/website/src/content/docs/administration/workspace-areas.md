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
| Agile | `agile` | Marks Backlog, Sprints and Board off in every project's resolved views. |
| Resources | `resources` | Marks the Team (resources) view off in every project's resolved views. |
| Time & cost | `time_cost` | Records the switch. **Hides nothing yet.** |
| Agents | `agents` | **Refuses every MCP token.** This is the existing `mcp_enabled` switch. |

"Resolved views" means the answer of `GET /api/v1/projects/{id}/views/` and what
reads it: the project header and **Customize views** dialog of the
[new interface](/features/interface/) (shell v2, behind the `shell_v2` flag). The
default interface does not read it, so its navigation does not change.

:::note[Not built yet]
- A page explaining that an area is off, and why, will be what a link into an off area
  opens. Today a direct link to a hidden view still opens the view.
- Settings rows for Agile, Resources and Time & cost will let an Admin change them in
  the web app. Until then they are changed only through the API (see below), including
  when the Customize views dialog says "Ask an admin". Agents already has its toggle
  under **Workspace settings → Agents**.
- Hiding in workspace navigation and in the ⌘K palette will follow.
- Time & cost will hide time and cost surfaces. Today its switch hides nothing.
:::

## Hidden is not the same as blocked

Agile, Resources and Time & cost only **hide** an area. They are not access control:

- Roles still decide who can do what. Turning an area off never removes a permission.
- The area's data is kept. Turning it back on brings everything back.
- The area's API keeps working. Integrations and scripts that read or write sprints,
  resources or time entries are not affected.

Agents is different. It is enforced by the server: while it is off, every MCP token is
refused, including a person's own `mcp:read` token. That stays true until agent actor
kinds arrive (#1063). People signed in to the web app are not affected.

## Who can change a switch

- Only a workspace **Admin** or **Owner**.
- Only as a signed-in person. `PATCH /api/v1/workspace/` takes the access token (JWT)
  issued at sign-in. An API token of any scope is refused with `403`, and the refusal
  is recorded in the agent action log. A token that could turn Agents back
  on would unlock itself, so a person has to make this change.
- The rule is about the fields, not the values. A token that sends a switch field is
  refused even if the value is unchanged, so a script that writes settings with a
  token must leave `agile_enabled`, `resources_enabled`, `time_cost_enabled` and
  `mcp_enabled` out of the request.
- Turning **Agile** off while any sprint is active needs a typed confirmation: send
  `confirm_text` set to the workspace's exact name. Without it the server answers
  `400` with `code: "confirm_required"` and `active_sprint_count`.

Each change writes a `workspace_capability_changed` entry to the
[audit log](/administration/audit-log/), with the area, the new value and an optional
reason.

## API

`GET /api/v1/workspace/` and `GET /api/v1/workspace/capabilities/` both return
`capabilities`, one entry per area. The second route returns only this list:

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

Every workspace member can read it. `changed_by` names who made the last change, and
it is shown only to a workspace Admin who is signed in. Everyone else, and every API
token (an Admin's own included), gets `null`, because the name can be the Admin's
email and the audit log is for Admins only. `changed_at` is shown to everyone.

`GET /api/v1/workspace/capabilities/` also accepts an MCP (`mcp:read`) token, which
`GET /api/v1/workspace/` does not. It refuses MCP tokens while Agents is off.

To change a switch, a workspace Admin sends
`PATCH /api/v1/workspace/`, authenticated with a sign-in access token (JWT), with
`agile_enabled`, `resources_enabled`, `time_cost_enabled` or `mcp_enabled`, plus an
optional `capability_reason`. For Agile, Resources and Time & cost this is the only
way to change them today.

`GET /api/v1/projects/{id}/views/` reports each view owned by an off area as
`source: "capability"` and `binding: "enforced"`. A person's own "show this view"
setting cannot override it.

MCP clients read the same switches with the `get_workspace_capabilities` tool, which
calls `GET /api/v1/workspace/capabilities/`.
