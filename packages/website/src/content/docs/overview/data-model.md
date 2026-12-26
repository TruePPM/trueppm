---
title: The data model, in 90 seconds
description: The one fact that makes TruePPM's hybrid model work — a sprint story and a WBS work package are the same database row, not two systems kept in sync.
---

Every persona guide eventually explains this, so here it is once, short enough
to link to instead of re-narrating.

## The one fact

TruePPM has **one table for work items** (`Task`). A phase, a deliverable, a
sprint story, and a milestone are all rows in that same table — not separate
objects synced between a "schedule" tool and a "board" tool.

A **work package** is a task with a duration and CPM dependencies: the PM's
Gantt bars. A **story** is the same kind of row, with a `sprint` foreign key
and a `story_points` field added, and a `parent` pointing at the work package
it decomposes: the Scrum Master's board cards. Story points roll up to the
parent work package automatically, because they're the same row's children —
not a second system reporting in.

## What follows from that

- **No sync, because there's nothing to sync.** A contributor drags a card to
  Done; the row's status changes; the PM's Gantt reads the updated row on its
  next render. There is no export, no webhook, no reconciliation job between
  "the board" and "the schedule" — there's one row, and two views of it.
- **Velocity feeds the forecast directly.** When a sprint closes, the
  completed story points roll up to their parent work packages, and TruePPM
  computes a revised duration suggestion from measured velocity — the PM
  reviews and applies it, non-destructively. Since 0.3, closing a sprint bound
  to a milestone also writes that milestone a fresh P50/P80 forecast band
  around its existing CPM date. The band is written automatically; the
  durations behind the CPM date are not — those change only when the PM
  accepts a suggestion.
- **An epic is a separate grouping.** A story's parent epic is independent of
  its place in the WBS, so an epic can gather stories from anywhere in the
  schedule hierarchy. Epics are left out of the schedule (CPM) and capacity
  math; their dates and points roll up from their stories.

## Go deeper

- [The Story](/the-story/) — the same idea, walked through as an eight-step
  narrative across a real program
- [Unified data model](/features/unified-data-model/) — the full field-by-field
  technical reference
