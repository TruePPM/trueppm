/**
 * The one project health vocabulary (web rule 7, ADR-0126 "One status
 * vocabulary": a dot is health, a pill/chip is state).
 *
 * A health band is a **server fact**, and this module deliberately holds no way
 * to compute one. `GET /projects/health-summary/` and
 * `GET /projects/{id}/status-summary/` both return it as `health_band`, from the
 * one `health_band.py::compute_health_band` — the manual `Project.health` override
 * when it is not AUTO, otherwise the P80 against the commitment, or
 * `not_computable` when either is missing (ADR-1464). A surface that prints a
 * band word should read `HEALTH_BAND_LABEL` rather than a literal, so the
 * product cannot grow a second word for one reading.
 *
 * This module used to export a `deriveHealthBand(criticalCount, atRiskCount)`
 * for the shell chip, whose payload carried the counts but not the band. It was
 * only ever the counts branch, so it could not see the manual override, and the
 * chip printed "On track" over a project its own PM had reported Critical
 * (#3501). `status-summary` now carries `health_band` and the helper is gone —
 * do not reintroduce it. If a new payload cannot carry a band, add the field to
 * that payload rather than a second copy of the rule here.
 *
 * This is the only module that declares the band words. Every surface that
 * prints one — the shell health chip, the program rollup (`ProgramOverviewPage`,
 * which adds `unknown`), the my-projects summary, and the seven surfaces #3502
 * converted (`SchedulePulse`, `ProjectOverviewPage`, `myWorkFocus`,
 * `ProgramCard`, `UngroupedProjectsSection`, `CapacityPreflight`, and
 * `projectHealth`, which folds these in and keeps its own `Auto` local — that
 * is a choice in the override editor, not a band) — reads `HEALTH_BAND_LABEL`
 * and maps its own key shape onto the band keys at the edge, never restating
 * the words. `healthBand.conformance.test.ts` enforces this: a module that
 * declares its own object literal restating two or more of the three words
 * fails the build, so this claim cannot go stale silently the way the
 * seven-surface count did.
 *
 * That is not a style preference: the shell health chip used to map the same
 * three states onto its own private words ("At risk" for critical, "On watch"
 * for at-risk), so the top bar and the page beneath it disagreed about the same
 * project, and "On watch" appeared nowhere else in the product (#3470).
 */
export type HealthBand = 'on_track' | 'at_risk' | 'critical' | 'not_computable';

/** The band word every surface prints. Never inline one of these strings. */
export const HEALTH_BAND_LABEL: Record<HealthBand, string> = {
  on_track: 'On track',
  at_risk: 'At risk',
  critical: 'Critical',
  not_computable: 'Not computable',
};

/** Why a program's band is `not_computable` (ADR-1464 §4), as the server states it. */
export type ProgramHealthReason = 'no_projects' | 'no_child_computable';

/** The sentence beside a program's "Not computable", on its overview and in the Work list. */
export const PROGRAM_HEALTH_REASON_TEXT: Record<ProgramHealthReason, string> = {
  no_child_computable: 'No project has both a commitment and a forecast.',
  no_projects: 'No projects yet.',
};

/**
 * Read a band off the wire. `health_band` is an open enum (ADR-1464 §3): a value this
 * bundle does not know means "no band we can state", never a word it would have to guess.
 * `undefined` passes through, because an absent field is a failed read, not a band.
 */
export function knownHealthBand<T extends string | undefined>(
  value: T,
): HealthBand | Extract<T, undefined> {
  if (value === undefined) return undefined as Extract<T, undefined>;
  return Object.hasOwn(HEALTH_BAND_LABEL, value) ? (value as HealthBand) : 'not_computable';
}
