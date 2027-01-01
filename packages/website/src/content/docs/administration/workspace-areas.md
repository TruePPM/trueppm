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

| Area | Key | What turning it off will hide |
|---|---|---|
| Agile | `agile` | Product backlog, Sprints and Board in every project, and the sprint links and sprint rows that lead to them. |
| Resources | `resources` | Team, People, the Directory and program resource views. The timesheet approval queue on People stays. |
| Time & cost | `time_cost` | The timesheet, the timesheet approval queue on People, and the log-time actions in navigation and the palette. |
| Agents | `agents` | The Agents pages. **Also refuses every MCP token** (the existing `mcp_enabled` switch). |

To change a switch, open **Workspace settings → Areas**. In the web app, an off area
will:

- leave the navigation (both interfaces) and the ⌘K palette;
- leave your notification preference rows, the two sprint rows in a project's
  notification settings included (saved choices are kept);
- show **⊘ Agile is off · Why** under the project's **More** menu, in the
  [new interface](/features/interface/);
- show **⊘ Off in {workspace}** and "Ask an admin" in **Customize views**;
- open an explanation page from a direct link, instead of the page itself;
- send you somewhere that is on when the app picks the page for you: a project
  opens on its Dashboard, and a task from search or a notification opens on the
  Schedule.

Turning off Agile, Resources or Time & cost while the area holds data will first show
what it hides and ask you to confirm. Turning **Agile** off while a sprint is active will
also ask you to type the workspace name, and will send an Inbox notice to the Product
Owner and Scrum Master of each project with an active sprint. The page then lists who
was told. Two groups are not sent the notice and are not listed:

- someone who turned off "project settings changed" notices;
- an account on the
  [signal-only profile](/features/notifications/#new-accounts-start-on-signal-only) that
  has not turned those notices on. Signal-only is how new accounts will start, so a
  newly added Product Owner or Scrum Master may hear nothing. It does not apply to
  anyone who administers a project or the workspace, unless they saved their
  notification choices before gaining that role.

Check the list and tell anyone missing from it yourself.

While Agents is off, **Workspace settings → Agents** will show how many token requests
have been refused since it was turned off.

:::note[Not built yet]
- Time logging from inside a task, and cost fields inside pages that belong to no
  area, will stay visible while Time & cost is off.
- A program's Backlog stays visible while Agile is off.
- A tab with a project open will pick up a change at once. Other tabs will see it
  when their app next reloads workspace settings.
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
- Turning off Agile, Resources or Time & cost while it holds data needs
  `counts_as_of`. The first request answers `400` with `counts` and `counts_as_of`
  (`code: "counts_required"`, or `confirm_required` while a sprint is active). Send
  that `counts_as_of` value back unchanged within 10 minutes. Agents never needs it.
- The response to turning Agile off includes `notified`: a list of
  `{user_id, name, roles}`.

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

The web app's switches send `PATCH /api/v1/workspace/`. You can send it yourself,
authenticated with a sign-in access token (JWT), with `agile_enabled`,
`resources_enabled`, `time_cost_enabled` or `mcp_enabled`, plus an optional
`capability_reason`.

`GET /api/v1/projects/{id}/views/` reports each view owned by an off area as
`source: "capability"` and `binding: "enforced"`. A person's own "show this view"
setting cannot override it.

A workspace Admin who is signed in also gets `agent_refusals_since_off` on
`GET /api/v1/workspace/` while Agents is off. It is `null` otherwise.

Each change will also emit the `capabilities.changed` webhook. Its payload is
`{"name": "Workspace areas", "summary": "agile off", "changes": [{"key": "agile", "enabled": false}]}`:
`summary` names every area that changed, comma-separated. There is no workspace-scoped
webhook, so every project and program webhook subscribed to it receives one delivery,
except on a trashed project or program.
Open project boards receive a `capability_changed` WebSocket event with the `changes`
list only.

For operators, `GET /api/v1/health/mcp/` serves the Prometheus gauge
`trueppm_mcp_refusals_recent{constraint}`: agent-token requests refused in the last
hour. A scraper reads it with the
[metrics token](/administration/dead-letter-alerting/#the-metrics-token), like `/api/v1/health/email/`.

MCP clients read the same switches with the `get_workspace_capabilities` tool, which
calls `GET /api/v1/workspace/capabilities/`.
