# ADR-1801: A project default for the resolved view set

## Status

Accepted (2027-01-01). Extends ADR-1478.

## Context

ADR-1478 resolves the view set per (user, project) from the methodology, the workspace area
switches, the role lens seed and the person's own choices. Nothing is shared by a team, so
two members of one project can start from different tabs (#1593). `surface_visibility`
(ADR-0193) is a different axis: four leaf surfaces (reporting, time tracking, baselines,
Monte Carlo), not the view tabs.

## Decision

- `Project.default_hidden_views`: nullable JSON list of hideable view keys. `NULL` means no
  default; `[]` means "show everything".
- Precedence: always-on, workspace area switch, the person's own entry, **project default**,
  lens seed, methodology. When a default exists it decides every view that reaches it, so the
  seed and methodology layers are skipped: a default that only added hides would still leave
  members with different tabs. Methodology stays advisory (ADR-0041), so a default may show a
  view the methodology would hide. Source value: `project`.
- `PUT`/`DELETE /projects/{id}/views/default/`, Project Manager or above, refused on archived
  projects. It writes no member's row.
- The person always wins: their own show or hide outranks the default; `use_project_default`
  drops their entries; "Show all" records their own show for each defaulted view.
- Clients of `/views/` get `project_default`, so an agent can explain a `project` source.
- The write broadcasts the existing `project_updated` event.

## UX

In the Customize views dialog, a "Project default" row: its state, and for Project Manager or
above **Set my views as default** and **Clear default**. The set saved is what the dialog
shows as off, excluding areas the workspace turned off. When a default exists, the reset
button reads **Use project default**. Rows read "Shown · project default" or
"⊖ Hidden by project default".

## Consequences

- Migration `projects/0228` is additive and nullable; an older pod ignores the column.
- A team-level or program-level default is not included.
- View **order** is not customizable at any level and is unchanged.
