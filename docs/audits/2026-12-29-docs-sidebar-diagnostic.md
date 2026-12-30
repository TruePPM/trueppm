# Docs sidebar diagnostic (2026-12-29, #3894)

**Scope:** the live sidebar in `packages/website/astro.config.mjs`. Frozen `0.4/`
pages are not counted.

**Limit:** the surface-sprawl issue (#3887) has not produced its surface inventory
yet. The surface mapping below is provisional, made from page titles and the
descriptions in front matter, and should be redone against that inventory.

## Entry count

209 entries for 209 live pages plus the homepage, which has no entry. No page is
unlisted and no entry is dead.

| Section | Entries |
|---|---|
| Features | 73 |
| Administration | 42 (5 under Configuration) |
| Getting Started | 16 |
| API | 15 (10 under API reference) |
| Architecture | 14 |
| Overview | 13 |
| Scheduler Library | 13 |
| Guides | 8 |
| Integrations | 8 |
| Contributing | 4 |
| About | 2 |
| The Story | 1 |

Features breaks down as Agile 23, Scheduling 15 (5 under Schedule view),
Collaboration 12, Foundations 11, Reporting & Risk 6, Settings 6.

## Surfaces with three or more pages

| Surface | Pages |
|---|---|
| Sprints | `sprints`, `plan-sprint`, `estimation-poker`, `sprint-backlog`, `sprint-burndown`, `sprint-milestone-rollup`, `capacity-preflight` (7) |
| Schedule view | `schedule` and its four sub-pages, `schedule-toolbar`, `schedule-build-mode`, `schedule-placement` (8) |
| Board | `board`, `board-sprint-panel`, `wip-overload` (3, plus `filtering`, `labels` and `board-sharing`, which also serve other views) |

Several of these describe one dialog or panel (`plan-sprint`, `sprint-backlog`,
`sprint-burndown`, `wip-overload`, each under 100 lines). They are the candidates
to merge **if** #3887 folds the panel into its parent surface.

## Entries with no screen of their own

`unified-data-model` and `metric-vocabulary` (concepts), `monte-carlo-method`
(explanation), `jira-import` (API-only), `mcp-server` and `mcp-connect` (client
setup), and the Scheduler Library section (a Python package, not a UI). None of
these is sprawl: each documents a concept, an interface or a library.

## Diátaxis check

The issue expected tutorial, how-to and reference pages for one feature sitting as
three siblings. That pattern was not found in the pairs checked. `monte-carlo` and
`monte-carlo-method` (reading a forecast, and how it is computed), and
`mcp-connect` and `mcp-server` (setup steps, and what the server offers), are
deliberate splits of different kinds of page. The length of the sidebar comes from
**one page per panel or dialog**, not from one page per documentation kind. This
was judged from titles, descriptions and length, not by reading all 73 Features
pages.

## What changed with this record

Sibling entries for one feature are now nested in collapsed groups: Board,
Sprints, Velocity, Monte Carlo and MCP. No page was moved, merged or deleted, and
no URL changed. The entry count is unchanged; the Agile group goes from 23 visible
rows to 14.
