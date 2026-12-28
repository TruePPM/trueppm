# ADR-1464: The derived health band reads P80 against the commitment; worst child stops at Program; Workspace has no health in OSS

## Status

Accepted (2026-12-27)

> **Implementation status (2026-12-27):** implemented for 0.5 (#3901). Two readings of this
> ADR to know: the program band ships as `health_band` beside `program_health`, which stays
> the ADR-0088 schedule rollup; and the Work list shows program badges as well as project
> badges since #5583, from `GET /programs/health-summary/`. That read returns each program's
> own band and `derivation`, reduced by the same function as the program rollup, for the
> programs the caller is a member of. It counts and combines nothing across programs. The token refusals for moving and archiving a committed
> project shipped after the rest, also for 0.5 (#5584).
>
> **Rulings (2026-12-27, maintainer):**
> - **The commitment order in Decision 1 stands.** The active baseline comes first, so taking
>   a new baseline moves health even when the commitment tick is off.
> - **The per-band counts on My Work's "My projects" strip stay.** They cover only the
>   reader's own projects, so they are a personal view and not the workspace total that
>   Decision 5 leaves to Enterprise. The Work list still shows no counts.
> - **A token may not move the line health is measured against.** The guard on
>   `Project.commitment_date` was not enough, because sources 1 and 3 were still writable.
>   Committing a plan, activating a baseline, deleting the active one, writing a program's
>   `target_date`, and importing an active baseline all take a person. So does moving a
>   project between programs, or deleting, splitting or restoring a program, when a
>   project's commitment is that program's date, and deleting a project that holds a
>   commitment (below). The move, delete and split rules were widened on 2026-12-28 (last
>   ruling below). A refused attempt is a `refused` `AgentAction`. Left open on purpose,
>   because the date does not move: capturing a comparison baseline, loading a bundled
>   sample, and shifting a sample's dates (the plan, its saved forecasts and its
>   commitment move together).
> - **A rebuild is judged by what it replaces, not by what it carries (2026-12-27).** A seed
>   import with `replace` trashes every project of the old program and builds new ones
>   from the document. A document with no commitment in it passed the import guard, and
>   the rebuilt project came back with nothing to be measured against. So a token is
>   refused when the program being replaced has a target date, or a live project in it
>   has a commitment date or an active baseline. The check runs again under the row
>   locks, before the teardown, and the worker that fills the new program deletes
>   nothing. Loading a sample over the copy the caller already has is the same teardown
>   and stays open: every bundled sample ships active baselines, so the guard would
>   refuse every token reload while remove-then-load still got there, and the rebuild
>   carries the bundled file's commitments, never the caller's. A commitment a person
>   changed on a sample project is therefore reset by a token's reload.
> - **No token may delete a project that holds a commitment (2026-12-27).** This reverses
>   an earlier note here that left deleting open, because a new project "has no commitment".
>   That is false in a program with a target date: one token deleted a critical project
>   with its own date of June 12, created another in the same program, and the new one was
>   measured against the program's August 11 and read on track. So deleting a project, to
>   Trash or for good, takes a person when any of the three sources reaches it. The same
>   holds for the workspace reset, and for removing a sample program that also holds a
>   committed project that is not sample data. The check locks the program and project
>   rows, so a plan committed meanwhile is seen or lands after the delete. A project with
>   no commitment stays deletable by a token.
> - **Sample data stays open to a token, reload and removal alike (2026-12-27).** Loading a
>   sample again, shifting its dates and removing it delete only bundled projects. A
>   reload never replaces a program that contains a live real project.
> - **Creating a project in a dated program stays open to a token.** The new project is
>   measured against the program's date, and the committed one stays beside it with its
>   own band, so creating alone does not improve the program's worst-child band.
> - **No token may take a committed project out of its program, or archive one
>   (2026-12-28, #5584).** This closes the two paths an earlier note here left open.
>   (1) A token could move a project that has its own commitment date or an active
>   baseline out of its program and create a new project there. The program's band then
>   read on track, while the moved project stayed critical. Deleting the program and
>   splitting the project out are the same move, so they are refused too. (2) A token
>   could archive a committed project, which hid it from the My Work health list without
>   changing a band. "Committed" is the predicate the delete rule uses (any of the three
>   sources), read under the same program and project row locks. Still open to a token: an
>   uncommitted project, putting a standalone committed project into a program,
>   unarchiving, and a split that leaves the committed project where it is. Restoring a
>   program keeps its earlier rule, because it returns projects to the band that counts
>   them.
>
> **Before implementation (2026-11-22):** design only. Verified on `main`:
> `compute_health_band()` (`projects/views.py`) derives the band from
> `health_count_filters()`. An incomplete leaf with `is_critical` (`total_float == 0`, see
> `engine/backward.py`) makes the project **critical**, and one with ≤5 days of float makes
> it **at risk**. A PM's `Project.health` override wins and is labeled
> `health_band_source=reported`. `p80_delta_vs_commitment_days`, `commitment_date` and
> `commitment_source` already exist on the Monte Carlo payload (`scheduling/serializers.py`,
> `projects/metric_provenance.py`, ADR-1314). `Program.rollup_aggregation_policy`
> defaults to `AggregationPolicy.WORST`.

## Context

Layer: **Programs and Projects**, with Program rollup in OSS. Portfolio and Workspace health scores are Enterprise (#3901 enterprise-check ruling, 2026-09-18).

**Correction to earlier Pass 4 handoff text:** the derived health rule has **no dedicated ADR**. The handoff called it "ADR-0133", but ADR-0133 is *server-derived task capabilities*, which the health code cites only for its "one rule computed server-side" principle. Under **ADR-1314** the owner of `health_band` is `GET /projects/{id}/status-summary/`.

**Problem.** Every project with unfinished work has a zero-float chain, so the derived band reports **Critical for almost every active project** that has no PM override. A signal that is always red carries no information. Pass 4 (canvas section 5, decided 2026-11-22) chose these rules:
- The derived band is P80 against the commitment.
- The PM override stays, and is labeled.
- The worst-child rollup stops at Program.
- Workspace shows no health and no counts in OSS. Counts are Enterprise under the #3901 ruling (enterprise-check, 2026-11-22).

## Decision

1. **The derived branch** of `compute_health_band()` thresholds the **existing** owner metric `p80_delta_vs_commitment_days`:
   - ≤ 0 → `on_track`;
   - 1–5 → `at_risk`;
   - more than 5 → `critical`;
   - null → `not_computable`, with `health_reason` copied from `p80_delta_vs_commitment_reason` (`no_commitment`, `no_forecast`).

   **Commitment sources** (VoC round 3), tried in this order:
   1. the active baseline's finish (`baseline`);
   2. the new **`Project.commitment_date`** (`project_target`);
   3. the program's `target_date` (`program_target`).

   Without source 2, a project outside a program could get a band only by being baselined. That would make "Not computable" the default state for most standalone projects.
   - `commitment_source` gains the value `project_target`, and `METRIC_DEFINITIONS` gains `commitment_date.project_target`.
   - The "Not computable · no commitment" badge carries a **Set commitment** action for project Admin and Owner. It writes `commitment_date` through `PATCH /projects/{id}/`, from a human session only, and records it in project history.

   The thresholds use that metric's documented unit ("calendar days measured in working time"). UI copy says "days", not "working days" (a correction to the Pass 4 frames). The thresholds are module constants, not settings (Q5.2 deferred).
2. **The PM override is unchanged.** `Project.health` still wins (`health_band_source=reported`). The response adds:
   - **`engine_band`**: the derived band even when overridden, so the UI shows “PM reports ◆ · engine says ✓”;
   - **`health_reported_at`**: a new nullable field on `Project`, set when `health` moves off AUTO. It drives the override's age display and a reconfirmation prompt at 14 days (Q5.8).
   - **Batch reconfirm** (VoC round 3): `POST /projects/reconfirm-health/` takes a list of project IDs. It applies the per-project permission check to each, resets `health_reported_at` for every ID that passes, and returns a result per ID. The Work list offers it as one action, so a PM or PMO with many overrides doesn't have to answer a prompt per project.
3. **Contract and versioning.** `health_band` keeps its name and values, plus the new value `not_computable`. New fields: `band_basis` ∈ {`p80_vs_commitment`, `float_counts`} (always present), `engine_band`, `health_reason` and `health_reported_at`.
   - **`health_band` is an open enum.** The OpenAPI description says clients must treat an unknown value as `not_computable`, so `not_computable` and any later value isn't a breaking addition (VoC round 3).
   - `?health_basis=float_counts` returns the old derivation for **one minor release**, with `Deprecation` and `Sunset` headers and a `changed` changelog fragment that names the removal release (Q5.7).
   - `status_update_services.derived_health` and every other caller go through the one function (ADR-1314 owner rule).
4. **Program rollup.**
   - The worst-child rule is the existing `AggregationPolicy.WORST` (the default), so ADR-0088 is unchanged.
   - Not-computable children are **excluded from the band and disclosed**: the rollup gains `derivation{rule, driver_project, total, computable, reported}`.
   - A program whose children are all not computable is `not_computable` (“no child computable”).
   - The program's `as_of` is its oldest child's.
5. **Workspace has no health at all in OSS.** It has no band and **no counts**. The Work list shows each program's and standalone project's **own** badge, side by side, and nothing is computed across them.
   - Counts per band across programs would be an aggregation across programs. The #3901 enterprise-check ruling (2026-09-18) allows Workspace health in OSS only where “no computation, comparison, or aggregation across Programs happens anywhere”. Re-confirmed in this ADR's enterprise-check, 2026-11-22.
   - A workspace counts or summary view is an **Enterprise** read over the OSS per-program fact, and it must read that fact rather than recompute it.
   - #3901 receives a superseding note: computed band, override kept, and no manual 7-stage scale.
6. **ADR-0698 is unaffected.** The forecast's added time stays neutral. Color expresses only this band, which is the at-risk or critical signal that rule 172 reserves color for.

## Alternatives Considered

| Option | Pros | Cons |
|---|---|---|
| Keep the float-count rule | No migration of meaning | Almost always red, so it can't inform |
| A manual 7-stage downward cascade (#3901 as filed) | Simple, and no engine involvement | Self-reported (“watermelon”). Seven colors can't each carry a glyph and a word, and three of them would be red. |
| A blended score (schedule, cost, staffing) | One number | Opaque, which contradicts “computed, not guessed”. Cost and staffing keep their own chips (Q5.1). |
| A Workspace band | One glance for executives | Portfolio health score territory, which is Enterprise (#3901 ruling) |

## Consequences

- Easier: the band now means something, every band traces to one number with an `as_of`, and the PM's voice is kept and labeled.
- Harder: a semantic change on a shipped field. That requires the deprecation window, `band_basis`, an upgrade note, and a check of downstream alert rules.
- Risks:
  - Projects without a baseline, a project commitment date or a program target become `not_computable`. That is honest, and the badge's Set commitment action plus the checklist (canvas 8c) prompt the user to set one.
  - Stale PM overrides. These are mitigated by the age display and reconfirmation.

## Implementation Notes

- P3M layer: Programs and Projects.
- Affected packages: api, web (HealthBadge), mcp (reads carry `band_basis` and `_provenance`), docs.
- Migration: yes. These fields, all expand-only:
  - `AddField(Project.health_reported_at, null=True)`;
  - `AddField(Project.health_report_note, blank=True)` (AI-review);
  - `AddField(Project.commitment_date, null=True)` (VoC round 3).
- API changes: yes, as listed in items 3–5. `docs/api/openapi.json` is regenerated, and the schema-guard fixtures are updated.
- OSS.

### Durable Execution
1. Broker-down behavior: N/A. The band is computed on read from persisted Monte Carlo and baseline facts, with no new async work.
2. Drain task: N/A.
3. Orphan window: N/A.
4. Service layer: `compute_health_band()` remains the single function, extended in place.
5. API response: synchronous read.
6. Outbox cleanup: N/A.
7. Idempotency: a pure function of stored facts.
8. Dead-letter: N/A. A missing forecast yields `not_computable` with its reason, never a guess.

### AI-review amendments (2026-11-22)
- **Provenance:** the band carries `derivation{basis, p80, commitment_date, commitment_source, delta, mc_run_id, as_of}` from the owner metric (ADR-1314), so an agent can cite why a project is ◆. The program rollup's `derivation` names `driver_project` with that project's own derivation.
- **Write safety:** the PM override (`Project.health`) requires a human session. An agent cannot set a band. A token attempt is a `refused` `AgentAction`.
- **Decision memory:** setting an override takes an optional `health_report_note`, a new nullable text field on `Project`. The override (who, when, from what to what, the note) is a decision written to #1059 when that lands. Until then it goes to project history.
- **MCP:** the existing status-summary MCP read gains `band_basis`, `engine_band`, `health_reason`, `health_reported_at` and `derivation`.

### Enterprise-check (2026-11-22)
**OSS** for the project band, the PM override and the Program worst-child rollup. Program is an OSS entity, and rolling up within one program is not portfolio governance. **Enterprise** for any Workspace-level aggregate, including plain counts per band, under the #3901 ruling. Cited: `overview/the-oss-enterprise-line.md` (“OSS gives you reality and why”: a band with its derivation is reality, and a cross-program health summary is portfolio health-score territory).

### VoC round 3 amendments (2026-11-22)
Surfaced by a simulated persona panel (VoC round 3, evidence tier E0). It is not user research. Each change is adopted on its merits.
- **Project commitment date** (Decision 1): a third commitment source, plus the Set commitment action. It is one project's own fact, so it stays OSS under the #3901 ruling.
  - Would be refuted if: demos show that real project sets are routinely baselined at kickoff, or sit in programs that have target dates.
- **Batch reconfirm** of PM overrides (Decision 2).
- **Open enum** for `health_band` (Decision 3).
- **Upgrade notes:** the release that removes `?health_basis=float_counts` names the removal in `getting-started/upgrade.md`, beside the changelog fragment.

### On Acceptance
- [ ] Sweep `--adr 1464` (#3901) and record the count. Add the superseding note to #3901.
- [x] Enterprise counterpart filed 2026-11-22: trueppm-enterprise#210 (workspace and portfolio health summary, reading the per-program fact).
- [x] Update `METRIC_DEFINITIONS["health_band"]` and the HealthCluster docs in the same change.
