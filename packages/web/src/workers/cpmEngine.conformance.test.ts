import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { runCpmForwardPass } from './cpmEngine';
import type { CpmEdge, CpmTask } from './cpmWorker.types';

// Why this file exists, and why it checks so little (issue #3091).
//
// `packages/scheduler/tests/test_wasm_conformance.py` proves the Python and Rust
// engines agree on the shared fixtures. Neither of them is what a browser runs
// during a drag: per ADR-0015's 2026-04-13 amendment the preview worker uses this
// native TypeScript engine on purpose, so nothing checked it against the same
// fixtures the two server engines are held to.
//
// The scope boundary USED to be a quote from ADR-0015's 2026-04-13 amendment,
// saying `cpmEngine.ts` "lacks: backward pass, float computation, calendar
// awareness, all four dependency types (SS/FF/SF), and `planned_start` (SNET)
// constraint support". That description went stale without anything noticing:
// the shipped engine implements SS/FF/SF, calendar-aware day stepping and
// negative lag (#1493), the ADR-0132 progress floors (#2813, #3053), and now
// SNET (#3535). The allowlist was still sized to the 2026-04-13 sentence — 3 of
// 32 shared fixtures — which is how BOTH #3535 mechanisms reached production
// under a green conformance gate.
//
// So the scope is now stated as a measured fact rather than a quotation. Every
// fixture is classified exactly once, either in IN_SCOPE_FIXTURES (asserted
// date-for-date against the Python engine) or in OUT_OF_SCOPE with the specific
// capability it needs. `classifies every shared fixture` fails when a new
// fixture is added and named in neither — the ratchet that stops this list
// silently falling behind the engine a second time.
//
// Still deliberately NOT full conformance: only the forward pass
// (`early_start` / `early_finish`) is asserted. Late dates, floats,
// `is_critical` and the critical path are not computed by this engine at all.

const SECONDS_PER_DAY = 86_400;

const FIXTURES_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../wasm-scheduler/fixtures',
);

/**
 * Fixtures within `cpmEngine.ts`'s measured capability — asserted date-for-date
 * against the Python engine's expected output.
 *
 * The list is explicit rather than derived so the scope decision is reviewable,
 * and `describes a fixture cpmEngine.ts can actually schedule` re-checks each
 * entry against the predicate — a fixture that gains a per-task calendar or a
 * SNET constraint fails there rather than producing a mystery date mismatch
 * below.
 *
 * Widened from 3 to 11 in #3535. The eight additions cover the four dependency
 * types, positive and negative lag, and the weekend arithmetic around each —
 * all capability the engine has had since #1493 and that nothing was checking.
 */
const IN_SCOPE_FIXTURES = [
  'basic_fs_chain',
  'diamond_graph',
  'milestone_tasks',
  'fs_lag_weekend',
  'fs_negative_lag',
  'fs_negative_lag_weekend',
  'ss_negative_lag_weekend',
  'max_duration_boundary',
  'ff_lag_weekend',
  'ss_lag_weekend',
  'ss_connected_critical',
  // #4079: milestones as instants across every link type and lags around them.
  'milestone_instant_links',
  // #4145: SF from ordinary work, with the predecessor's start reached through
  // an FS chain rather than a planned_start, so this adapter can place it.
  'sf_from_work_chained',
  // #4174: the fix is backward-pass only (a terminal milestone's late seed);
  // this fixture's forward-pass shape (a calendar-aware FS+lag reaching a
  // milestone) is ordinary and unaffected, and this suite asserts only
  // early_start/early_finish.
  'milestone_terminal_lag_seed',
  // #4218: SF-only successors placed BEFORE the project start, reached from one
  // unconstrained source. This engine never applied the project-start floor, so
  // it already agrees with the server engines here; this pins that it stays so.
  'sf_before_project_start_chain',
  // #4323: zero-lag FF and SS from the LinkTypes.mpp known-answer slice, both
  // already-supported link types, one source task, no calendar exceptions.
  'msproject_ff_ss_whole_day',
  // #4333: a positive SF lag from a Monday start (work and milestone
  // predecessors, and into a milestone) counts from the start instant, so the
  // weekend before it cannot absorb the lag. One source task, Mon-Fri.
  'sf_positive_lag_monday_start',
  // #4170: the project's composed calendar now reaches the preview
  // (`ProjectDetail.scheduling_calendar`), and this adapter threads each
  // fixture's `calendar` through exactly that path. These were the five
  // "engine gap: holidays / mask" exclusions #3535 measured at 2-7 days off.
  'calendar_exceptions',
  'fs_lag_holiday_week',
  'six_day_mask',
  'ss_lag_alt_weekend',
  'reserved_fields_and_met_deadline',
  // #4170: written for this change — a Mon-Sat mask with overlapping and
  // adjacent holiday ranges inside the span, across FS, SS+lag, FF+lag and a
  // milestone, so the client's interval merge is exercised too.
  'drag_span_holiday_six_day_mask',
] as const;

/**
 * Every other shared fixture, with the reason it cannot be asserted here.
 *
 * This is the half that keeps the gate honest. An allowlist alone cannot
 * distinguish "deliberately excluded" from "nobody looked", and that ambiguity
 * is exactly what let a 3-fixture list survive four capability expansions. A
 * reason recorded here is a claim someone can check; an absence is not.
 *
 * `engine gap` entries are real divergences from the Python engine, measured in
 * #3535 — not adapter limitations. They are the honest cost of ADR-0599's
 * preview carve-out, and each is reconciled by the server on commit.
 */
const OUT_OF_SCOPE: Record<string, string> = {
  // Adapter limitations — the harness below places exactly one source task.
  all_dep_types: 'adapter: 4 source tasks',
  parallel_critical: 'adapter: 2 source tasks',
  // #4180. The unrelated `W` task is a second source alongside `A`, kept in the
  // fixture to hold the project's critical path steady while the free-float
  // fix is exercised on the A->M->B chain.
  milestone_free_float_successor_lag_cap: 'adapter: 2 source tasks',
  canonical_to_json_roundtrip: 'serialization fixture, not a scheduling scenario',
  // Per-task calendars stay out on purpose (#4170): the Schedule previews one
  // project, whose every task the server schedules on that project's calendar,
  // so the preview is given one calendar. See ADR-0784's 2026-11 amendment.
  per_task_calendar_duration: 'engine gap: per-task calendars not modeled',
  per_task_calendar_six_day: 'engine gap: per-task calendars not modeled',
  per_task_calendar_backward_float: 'engine gap: per-task calendars not modeled',
  per_task_calendar_fs_lag_both_directions: 'engine gap: per-task calendars not modeled',
  per_task_calendar_ss_cross: 'engine gap: per-task calendars not modeled',
  // #4704: a seven-day predecessor into a Mon-Fri successor (FS, FF, SF).
  driving_edge_cross_calendar_fs: 'engine gap: per-task calendars not modeled',
  driving_edge_cross_calendar_ff: 'engine gap: per-task calendars not modeled',
  driving_edge_cross_calendar_sf: 'engine gap: per-task calendars not modeled',
  // #4436, #4526: each of these fixtures schedules against a named calendar
  // registry, which the single-calendar harness below cannot express (the
  // `describes a fixture cpmEngine.ts can actually schedule` predicate rejects them).
  lagged_fs_into_a_milestone_on_a_closed_week: 'engine gap: per-task calendars not modeled',
  milestone_inherited_cap_late_start: 'engine gap: per-task calendars not modeled',
  milestone_pinned_at_late_start_with_no_predecessor: 'engine gap: per-task calendars not modeled',
  start_of_day_finish_beside_seven_day_work: 'engine gap: per-task calendars not modeled',
  start_of_day_finish_on_a_narrower_calendar: 'engine gap: per-task calendars not modeled',
  start_of_day_milestone_past_work_on_its_own_calendar:
    'engine gap: per-task calendars not modeled',
  zero_lag_chain_reading_switched_by_a_narrower_week: 'engine gap: per-task calendars not modeled',
  zero_lag_milestone_chain_into_a_four_day_week: 'engine gap: per-task calendars not modeled',
  zero_lag_ss_chain_into_a_closed_week: 'engine gap: per-task calendars not modeled',
  per_task_calendar_id_no_registry:
    'adapter: harness precondition requires no calendar_id/calendars (engine ignores the id, which matches)',
  per_task_calendar_id_empty_registry:
    'adapter: harness precondition requires no calendar_id/calendars (engine ignores the id, which matches)',
  // The engine applies SNET (#3535) but the harness seeds every task at the
  // project start, which is not how a fixture's own planned_start reads.
  planned_start_snet: 'adapter: seeds all tasks at project start, overriding SNET',
  // #4527. Two unlinked source tasks (A and C), each pinned by planned_start and
  // progress, under a status date the harness deliberately omits.
  progress_started_snet_resume: 'adapter: 2 source tasks, needs statusDate and plannedStart',
  // #4145. Both pin a source task with planned_start so an SF successor has room
  // to finish before it. The SF-from-work rule itself is asserted here through
  // `sf_from_work_chained` (in scope), which reaches the same shape via FS.
  sf_lag_weekend: 'adapter: seeds all tasks at project start, overriding SNET',
  sf_from_work_vs_milestone: 'adapter: seeds all tasks at project start, overriding SNET',
  // #4225. The exact fuzz network, direct and via an inserted milestone side by
  // side, so it carries several unlinked source tasks in each half.
  milestone_project_start_floor_display_only: 'adapter: 8 source tasks',
  // Progress fixtures need actuals and a status date threaded through the
  // adapter; the engine implements the floors (#2813), the harness does not
  // feed them. Tracked as the next widening step.
  progress_completed_pin: 'adapter: does not thread actuals/status date',
  progress_completed_percent_only_constraints: 'adapter: does not thread actuals/status date',
  progress_completed_no_actuals_between_live_tasks: 'adapter: does not thread actuals/status date',
  // #4539. Completed work with no actuals is capped at the data date; the fix is
  // in the two server engines, and this adapter cannot feed the status date.
  progress_completed_no_actuals_capped_at_data_date: 'adapter: does not thread actuals/status date',
  progress_completed_milestone_capped_at_data_date: 'adapter: does not thread actuals/status date',
  // The same cap on completed work with an actual_start and no actual_finish.
  progress_completed_actual_start_capped_at_data_date: 'adapter: does not thread actuals/status date',
  progress_completed_non_working_actual_start_capped: 'adapter: does not thread actuals/status date',
  progress_completed_no_actuals_seven_day_chain: 'adapter: does not thread actuals/status date',
  progress_completed_no_actuals_milestone_instant: 'adapter: does not thread actuals/status date',
  progress_completed_actuals_milestone_instant: 'adapter: does not thread actuals/status date',
  // #5094. A milestone held by its SNET and closed with no actuals: the harness
  // seeds every task at the project start and threads no progress.
  snet_held_milestone_completed_without_actuals:
    'adapter: seeds all tasks at project start, overriding SNET; does not thread progress',
  progress_closed_milestone_open_predecessor: 'adapter: does not thread actuals/status date',
  progress_completed_successor_no_backward_constraint:
    'adapter: does not thread actuals/status date',
  progress_in_progress_remaining: 'adapter: does not thread actuals/status date',
  // #5015, #5034. The fractional-percent remaining-duration rule is computed by
  // the server engines; this engine takes the server's `remainingDuration` as
  // given and never derives it from percent_complete, so there is nothing to assert.
  progress_fractional_percent_parse: 'engine: reads remainingDuration, not percent_complete',
  progress_fractional_percent_decimal_floor:
    'engine: reads remainingDuration, not percent_complete',
  progress_k_of_n_percent_tolerance: 'engine: reads remainingDuration, not percent_complete',
  // #5182. The SS/SF link-anchor rule for percent-only progress lives in the two server
  // engines; this adapter threads neither percent_complete nor the status date.
  percent_only_link_monotone: 'engine: reads remainingDuration, not percent_complete',
  progress_actual_start_floors_early_start: 'adapter: does not thread actuals/status date',
  progress_out_of_sequence: 'adapter: does not thread actuals/status date',
  progress_status_date_floor: 'adapter: does not thread actuals/status date',
  progress_started_link_anchor: 'adapter: does not thread actuals/status date',
  progress_weekend_finish_late_seed: 'adapter: does not thread actuals/status date',
  // #3963. The engine DOES take the fix these two pin (`finishFromStart` /
  // `startFromFinish` now begin the walk on a working day), but the adapter
  // still cannot feed them — so the assertion lives in `cpmEngine.test.ts`
  // instead, where the actuals can be set directly. Excused for the adapter
  // gap, not for a missing capability.
  progress_non_working_actual_duration_walk: 'adapter: does not thread actuals/status date',
  progress_non_working_milestone_late_window: 'adapter: does not thread actuals/status date',
  // #4332. Pins the free-float "why" reading a Saturday actual_start correctly
  // (an SS predecessor's Friday-imposed date does not count as driving it).
  // Free float itself is outside this suite's scope either way (forward pass
  // only, per the file header) — excluded for the same actuals/status-date
  // adapter gap as every other progress_* fixture.
  progress_non_working_actual_start_driving_edge: 'adapter: does not thread actuals/status date',
  // #4641. A milestone closed on a non-working day after work: the fix is in the
  // two server engines; this engine's adapter cannot feed the actual_finish.
  progress_closed_milestone_non_working_day_after_work:
    'adapter: does not thread actuals/status date',
  // #4703. A closed milestone takes its end-of-day edge only from work on its
  // recorded day: the fix is in the two server engines; this engine's adapter
  // cannot feed the actual_finish or the handed-back live_day_end_on.
  progress_closed_milestone_predecessor_after_sign_off:
    'adapter: does not thread actuals/status date',
  // #4458: split milestone actuals; the split-actual preview case is pinned in
  // cpmEngine.test.ts instead, on the dates the server hands the client.
  progress_closed_milestone_split_actuals: 'adapter: does not thread actuals/status date',
  progress_closed_milestone_handed_back_edge_after_sign_off:
    'adapter: does not thread actuals/status date',
  // #5017. A closed milestone's day edge is decided by its sign-off pin alone,
  // and the link-instant exception: both fixtures feed actual_finish, which this
  // engine's adapter cannot, by design: the browser preview engine carries no
  // actuals (ADR-0599: preview only, the server has the last word). The rule is mirrored in the Rust engine
  // (`wasm:test` / `scheduler:snapshot-regression` assert it).
  progress_closed_milestone_edge_is_the_pin: 'adapter: does not thread actuals/status date',
  progress_closed_milestone_link_instant_exception: 'adapter: does not thread actuals/status date',
  progress_closed_milestone_link_instant_handed_back:
    'adapter: does not thread actuals/status date',
  // #4915. Several open, on-time and late predecessors behind a signed-off milestone;
  // excluded for the same reason: the fixture feeds actual_finish and live_day_end_on.
  progress_closed_milestone_several_predecessors: 'adapter: does not thread actuals/status date',
  // ADR-1474 (#4819). Open work with no remaining work keeps its SS/SF links on its
  // recorded or derived start; only the engine's own what-if perturbation sets it, and
  // this adapter threads neither actuals nor the status date.
  zero_remaining_links: 'adapter: does not thread actuals/status date',
  // #4345. Pins a milestone's free instant reading a work successor's Saturday
  // actual_start at its working-day start. Free float is outside this suite's
  // scope (forward pass only); excluded for the same actuals adapter gap.
  progress_saturday_actual_start_milestone_free_instant:
    'adapter: does not thread actuals/status date',
  // #4677. A started milestone's link reference is not capped below its actual
  // start: the fix is in the server engines, and this engine's adapter cannot
  // feed the actual_start the fixtures depend on.
  progress_fs_into_milestone_started_on_sunday: 'adapter: does not thread actuals/status date',
  progress_ss_into_milestone_started_on_saturday: 'adapter: does not thread actuals/status date',
  // #4690. Recording a milestone on its shown day: the fix is in the server
  // engines, and this engine's adapter cannot feed the actual_start/actual_finish
  // the fixture depends on.
  progress_milestone_recorded_on_forecast_moves_nothing:
    'adapter: does not thread actuals/status date',
  // #4079. Covered on a Mon-Fri week by `milestone_instant_links` (in scope);
  // this one adds a holiday (modeled since #4170) and an SNET milestone.
  milestone_instants_all_link_types: 'adapter: seeds all tasks at project start, overriding SNET',
  // #4173. The weekend-lag reading itself is asserted in `cpmEngine.test.ts`,
  // which can seed the fixture's two work sources directly.
  milestone_lag_after_weekend: 'adapter: 3 source tasks',
  // #4206. The lag-vs-reading rule itself is asserted directly in
  // `cpmEngine.test.ts`, which can build this shape with two source tasks.
  milestone_lag_display_fresh: 'adapter: 3 source tasks',
  milestone_after_non_working_actual_finish: 'adapter: does not thread actuals/status date',
  // #4183. Both need several independent work sources feeding one milestone:
  // the tie is between two of them, so a single seeded source cannot reach it.
  milestone_start_of_day_ties_finish_instant: 'adapter: 3 source tasks',
  milestone_reading_tie_free_float: 'adapter: 3 source tasks',
  // #4218. The SF-before-project-start rule itself is asserted through
  // `sf_before_project_start_chain` (in scope). This one also carries an SNET
  // task (F) and FS/SF-mixed tasks that the server floors at the project start,
  // which this engine does not (the same gap as `fs_negative_lag_floored`).
  sf_before_project_start:
    'adapter: seeds all tasks at project start, overriding SNET; mixed-link project-start floor not modeled',
  sf_before_project_start_data_date: 'adapter: does not thread actuals/status date',
  // #4635. A pre-start data date and pre-start SNETs on free, completed and
  // SF-linked tasks, with several unlinked sources; the harness feeds none of it.
  sub_start_floors_move_nothing:
    'adapter: does not thread actuals/status date; adapter: seeds all tasks at project start, overriding SNET',
  // #4635. The Schedule's three placement commits for an SF-linked task before the
  // project start: each pins B with an SNET the adapter overrides.
  sf_linked_snet_snap_to_start: 'adapter: seeds all tasks at project start, overriding SNET',
  sf_linked_snet_move_project_start: 'adapter: seeds all tasks at project start, overriding SNET',
  sf_linked_snet_start_at_earliest: 'adapter: seeds all tasks at project start, overriding SNET',
  // #4220. The waiver is decided by which link binds, and this engine models no
  // project-start floor for mixed links at all (see `sf_before_project_start`).
  sf_mixed_links_binding_rule: 'engine gap: mixed-link project-start floor not modeled',
  // A genuine forward-pass divergence, unrelated to calendars or the adapter.
  fs_negative_lag_floored: 'engine gap: negative lag is not floored at the project start',
  // #4272. Zero-lag FF into a milestone from an actuals-driven predecessor.
  milestone_ff_after_non_working_actual_finish: 'adapter: does not thread actuals/status date',
  // #4272. The FF predecessor finishes under a named six-day member calendar,
  // same shape as `per_task_calendar_six_day`.
  milestone_ff_after_six_day_calendar_finish: 'engine gap: per-task calendars not modeled',
  // #4344. The A->M and B->N chains carry the end-of-day cap being tested, but
  // each fixture adds a third, unconnected source (Z/W/S7) purely to drive
  // project_finish onto the shape the cap needs — three source tasks total.
  milestone_end_of_day_cap_weekend_finish: 'adapter: 3 source tasks',
  // #4344. Same three-source shape as `milestone_end_of_day_cap_weekend_finish`;
  // the milestone pair also sits on a named Mon-Thu calendar.
  milestone_end_of_day_cap_own_calendar:
    'adapter: 3 source tasks; engine gap: per-task calendars not modeled',
  // #4344. Same three-source shape; the third source runs under a named
  // seven-day calendar.
  milestone_end_of_day_cap_seven_day_sunday_finish:
    'adapter: 3 source tasks; engine gap: per-task calendars not modeled',
  // #4431. The SF twin of `milestone_end_of_day_cap_weekend_finish`: W (done on
  // a Saturday) sets project_finish beside the X->M and Y->N SF chains.
  milestone_sf_end_of_day_cap_weekend_finish:
    'adapter: 3 source tasks; adapter: does not thread actuals/status date',
  // #4431. The SF twin of `milestone_end_of_day_cap_own_calendar`: W, X and a
  // planned_start-pinned Y are three sources, and M/N sit on a Mon-Thu calendar.
  milestone_sf_end_of_day_cap_own_calendar:
    'adapter: 3 source tasks; engine gap: per-task calendars not modeled',
  // #4528. Each carries two unlinked sources (P and a long-running L that sets
  // project_finish) so the milestone's late start has a finish to cap against.
  milestone_start_of_day_late_start_after_lag_weekend: 'adapter: 2 source tasks',
  milestone_start_of_day_late_start_after_lag_weekend_data_date:
    'adapter: 2 source tasks; adapter: does not thread actuals/status date',
  milestone_start_of_day_late_start_capped_at_finish: 'adapter: 2 source tasks',
};

interface FixtureTask {
  id: string;
  name: string;
  duration: number;
  planned_start?: string | null;
  planned_finish?: string | null;
  percent_complete?: number | null;
  actual_start?: string | null;
  actual_finish?: string | null;
  calendar_id?: string | null;
}

interface FixtureDependency {
  predecessor_id: string;
  successor_id: string;
  dep_type: string;
  lag: number;
}

interface Fixture {
  id: string;
  start_date: string;
  tasks: FixtureTask[];
  dependencies: FixtureDependency[];
  calendar: { working_days: number; exceptions: { start: string; end: string }[] };
  calendars?: unknown;
}

interface ExpectedTask {
  id: string;
  early_start: string;
  early_finish: string;
  scheduled_start: string;
}

interface Expected {
  tasks: ExpectedTask[];
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

const loadFixture = (name: string): Fixture =>
  readJson<Fixture>(resolve(FIXTURES_DIR, `${name}.json`));

const loadExpected = (name: string): Expected =>
  readJson<Expected>(resolve(FIXTURES_DIR, 'expected', `${name}.json`));

/** Task ids with no incoming dependency — the tasks the network cannot derive. */
function sourceIds(fixture: Fixture): string[] {
  const withPredecessor = new Set(fixture.dependencies.map((d) => d.successor_id));
  return fixture.tasks.map((t) => t.id).filter((id) => !withPredecessor.has(id));
}

/**
 * Translate a shared fixture into the worker's wire shape.
 *
 * Every task is seeded at the project start, and the pass then places each one
 * AT its binding predecessor constraint — so the seed is a placeholder, not an
 * input to the answer. This used to rest on `relaxForward` being forward-only
 * (a seed at or before the true answer could only be pushed up to it); since
 * #3535 the pass relaxes in both directions, which makes the seed irrelevant
 * rather than merely harmless, and these fixtures produce identical output
 * either way. The single task the network does not derive is the source, which
 * the engine places from `newStartIso` — the same code path a drag uses.
 *
 * `statusDate` is deliberately omitted so no data-date floor applies (the
 * server fixtures carry none either), and no `plannedStart` is threaded, which
 * is why `planned_start_snet` sits in OUT_OF_SCOPE.
 */
function toWireSubgraph(fixture: Fixture): {
  tasks: CpmTask[];
  edges: CpmEdge[];
  sourceId: string;
} {
  const seed = fixture.start_date;
  const tasks: CpmTask[] = fixture.tasks.map((t) => ({
    id: t.id,
    earlyStart: seed,
    earlyFinish: seed,
    // Only feeds `isCritical`, which this suite does not assert — there is no
    // backward pass to produce a real late finish.
    lateFinish: seed,
    durationDays: t.duration / SECONDS_PER_DAY,
    isMilestone: t.duration === 0,
    name: t.name,
  }));
  const edges: CpmEdge[] = fixture.dependencies.map((d) => ({
    sourceId: d.predecessor_id,
    targetId: d.successor_id,
    type: d.dep_type as CpmEdge['type'],
    lag: d.lag / SECONDS_PER_DAY,
  }));
  return { tasks, edges, sourceId: sourceIds(fixture)[0] };
}

describe('cpmEngine forward-pass conformance with the shared scheduler fixtures', () => {
  it('names at least one in-scope fixture', () => {
    // Non-vacuity: an empty list would make every assertion below unreachable
    // while the suite still reported green.
    expect(IN_SCOPE_FIXTURES.length).toBeGreaterThan(0);
  });

  it('classifies every shared fixture as in scope or explicitly out of scope', () => {
    // The ratchet (#3535). A new shared fixture that this engine is never run
    // against is invisible — which is how a 3-of-32 allowlist survived four
    // capability expansions and let both #3535 mechanisms ship. Adding a
    // fixture now forces a one-line decision: assert it, or say why not.
    const fixtureNames = readdirSync(FIXTURES_DIR)
      // PROVENANCE.json is the sidecar provenance index (#4732), not a fixture.
      .filter((f) => f.endsWith('.json') && f !== 'PROVENANCE.json')
      .map((f) => f.slice(0, -'.json'.length));

    // Guard the guard: a wrong FIXTURES_DIR would make this pass on an empty
    // list while proving nothing.
    expect(fixtureNames.length).toBeGreaterThan(20);

    const classified = new Set<string>([...IN_SCOPE_FIXTURES, ...Object.keys(OUT_OF_SCOPE)]);
    const unclassified = fixtureNames.filter((n) => !classified.has(n));
    expect(unclassified, 'add these to IN_SCOPE_FIXTURES or OUT_OF_SCOPE').toEqual([]);
  });

  it('asserts at least one holiday fixture and one non-Mon–Fri mask (#4170)', () => {
    // Non-vacuity for the calendar widening: if every calendar fixture slid back
    // out of scope, the threading below would be asserted by nothing.
    const cals = IN_SCOPE_FIXTURES.map((n) => loadFixture(n).calendar);
    expect(cals.some((c) => c.exceptions.length > 0)).toBe(true);
    expect(cals.some((c) => c.working_days !== 31)).toBe(true);
  });

  it('does not both assert and excuse the same fixture', () => {
    const contradictory = IN_SCOPE_FIXTURES.filter((n) => n in OUT_OF_SCOPE);
    expect(contradictory).toEqual([]);
  });

  describe.each(IN_SCOPE_FIXTURES)('%s', (name) => {
    it('describes a fixture cpmEngine.ts can actually schedule', () => {
      const fixture = loadFixture(name);

      // The project calendar (mask + exceptions) is threaded through (#4170);
      // a per-task calendar registry is not.
      expect(fixture.calendars ?? null).toBeNull();
      for (const t of fixture.tasks) {
        expect(t.planned_start ?? null).toBeNull(); // no SNET support
        expect(t.calendar_id ?? null).toBeNull(); // no per-task calendars
        expect(t.actual_start ?? null).toBeNull();
        expect(t.actual_finish ?? null).toBeNull();
        expect(t.percent_complete ?? 0).toBe(0);
      }
      // The adapter derives exactly one task's dates from `newStartIso`; a
      // second source would keep its seeded dates and silently mis-compare.
      expect(sourceIds(fixture)).toHaveLength(1);
    });

    it('matches the expected early_start / early_finish for every task', () => {
      const fixture = loadFixture(name);
      const expected = loadExpected(name);
      const { tasks, edges, sourceId } = toWireSubgraph(fixture);

      // The fixture's calendar goes in exactly as `scheduling_calendar` would
      // carry it — raw ranges, merged by the engine's own `workingCalendar.ts`.
      const calendar = {
        working_days: fixture.calendar.working_days,
        exceptions: fixture.calendar.exceptions,
      };
      const { results } = runCpmForwardPass(
        tasks,
        edges,
        sourceId,
        fixture.start_date,
        undefined,
        calendar,
        // The source sits on the project start, which is what holds it there on
        // the server: a milestone held by the project-start floor links from its
        // own instant, not from the floor's earliest equivalent midnight (#5461).
        fixture.start_date,
      );

      expect(results).toHaveLength(fixture.tasks.length);
      const byId = new Map(results.map((r) => [r.taskId, r]));

      for (const et of expected.tasks) {
        // `PreviewTaskResult.earlyStart` carries the SPAN start (ADR-0752's
        // `scheduled_start`), which coincides with `early_start` only on
        // progress-free work — pin that so the comparison below stays honest if
        // a fixture ever grows an actual start.
        expect(et.scheduled_start).toBe(et.early_start);

        const actual = byId.get(et.id);
        expect(actual, `no preview result for task ${et.id}`).toBeDefined();
        expect(actual!.earlyStart, `${et.id}: early_start`).toBe(et.early_start);
        expect(actual!.earlyFinish, `${et.id}: early_finish`).toBe(et.early_finish);
      }
    });
  });
});
