# ADR-1794: `governance_class` is a descriptive label and gates nothing

## Status

Accepted (2026-12-31). Maintainer decision on #3299.

## Context

`Task.governance_class` (ADR-0036, #407) is one of the two axes of the hybrid taxonomy.
It is stored, cascaded over a subtree (ADR-0790), imported, exported and returned by the
API and the MCP server. Exactly one branch reads its value: the template gate count in
`apps/projects/project_templates.py` (a gated milestone). No scheduling, rollup, forecast,
board or workflow code branches on it. The third value, `hybrid`, behaves like `flow`
everywhere and appears in no seed fixture. The built-in "Regulated release" template does set
it, on its Preparation task (`bundled_templates.py` and `backfill_bundled_templates.py`), so a
project created from that template holds the value. This ADR does not change the template.

Three options were weighed: give it behavior, remove it from the UI, or remove the axis.
Giving it behavior is a feature that needs its own design. Removing the field risks
breaking anything built against the payload.

## Decision

1. Keep the column and keep the control. `governance_class` is a descriptive label, and UI
   and docs copy say that it blocks nothing.
2. The web pickers stop offering `hybrid` (create dialog, task drawer, classify popover,
   bulk edit). A task that already holds `hybrid` still shows it in the drawer and popover,
   and a save that does not touch the field does not change it.
3. The API, MCP reads, seed and MS Project import/export keep accepting and returning
   `hybrid`. There is no migration and no enum change.
4. Real gating belongs to the phase-gate work (#2983, ADR-1048), which models a gate as its
   own record. It does not turn this label into enforcement.

## Consequences

- No document, docstring or help string may name a consumer of `governance_class` beyond
  the template gate count, until one exists.
- No OSS consumer is planned. An Enterprise governance overlay may read the field through
  the API. No such consumer was verified, and this decision keeps the field so that none
  would break.
- The settings contract gate counts readers per field, not per value, so it does not see
  that `hybrid` is inert. This ADR is the record of that.
