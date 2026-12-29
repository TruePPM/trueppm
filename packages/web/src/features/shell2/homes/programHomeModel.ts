import type { Program } from '@/api/types';
import type { Project, MonteCarloResult } from '@/types';
import { outOfDateForecastIds } from '@/features/programs/outOfDateForecasts';
import { staleForecastLine } from '@/features/programs/ProgramOverview2';
import type { ProgramRollup } from '@/features/programs/ProgramOverviewPage';
import { noValueReason } from '@/features/programs/ProgramOverviewPage';
import type {
  ProjectHealthRow,
  ProjectSprintState,
  RunningSprint,
} from '@/hooks/useProjectsHealthSummary';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { HEALTH_BAND_LABEL } from '@/lib/healthBand';
import { iterationLabelForms, type IterationLabelForms } from '@/lib/iterationLabel';
import { projectPath } from '@/lib/refPath';

/**
 * View models shared by the PM home (#4769) and the Executive home (#4771). Both
 * read one program's server facts: the rollup's `p80_completion` and the driver
 * project's saved Monte Carlo run. Every figure is the server's; this file only
 * decides which state applies and joins rows (ADR-1314).
 */

export type ForecastHeroState =
  | { kind: 'loading' }
  | { kind: 'error' }
  /** The server has no P80 for the program; `reason` is its rule-119 reason, in words. */
  | { kind: 'none'; reason: string }
  | {
      kind: 'ready';
      p80: string;
      asOf: string | null;
      /** The server's sentence for `p80_completion`, shown verbatim. */
      definition: string | undefined;
      /** The project whose forecast sets the program's P80; the S-curve is its run. */
      driverProjectId: string | null;
      projectsWithoutForecast: number;
      /** Forecasts the P80 still counts that no longer describe their project's plan. */
      projectsWithStaleForecast: number;
      /** The program overview's sentence naming them; null when none is stale. */
      staleLine: string | null;
    };

export interface RollupQuery {
  data: ProgramRollup | undefined;
  isLoading: boolean;
  error: unknown;
}

export function forecastHeroState(q: RollupQuery): ForecastHeroState {
  if (q.error) return { kind: 'error' };
  if (q.isLoading || !q.data) return { kind: 'loading' };
  // `forecast` is served whether or not the KPI is enabled; the program overview reads it too.
  const kpi = q.data.forecast ?? q.data.kpis?.p80_completion;
  if (!kpi) return { kind: 'none', reason: 'No forecast yet' };
  if (!kpi.available)
    return { kind: 'none', reason: noValueReason('no_forecast') ?? 'No forecast yet' };
  if (typeof kpi.value !== 'string' || !kpi.value) {
    return { kind: 'none', reason: noValueReason(kpi.reason) ?? 'No forecast yet' };
  }
  return {
    kind: 'ready',
    p80: kpi.value,
    asOf: kpi.as_of ?? q.data.as_of ?? null,
    definition: q.data.definitions?.p80_completion,
    driverProjectId: kpi.driver_project_id ?? null,
    projectsWithoutForecast: kpi.projects_without_forecast ?? 0,
    projectsWithStaleForecast: outOfDateForecastIds(kpi).length,
    staleLine: staleForecastLine({ forecast: kpi, projects: q.data.projects }),
  };
}

/** The program a home opens on: the person's choice if it still exists, else the first given. */
export function chooseProgram(
  programs: ReadonlyArray<Program> | undefined,
  chosenId: string | null,
): Program | null {
  if (!programs || programs.length === 0) return null;
  return programs.find((p) => p.id === chosenId) ?? programs[0];
}

/**
 * "Biggest slip" focus card. The delta is the server's working-time measure
 * (`p80DeltaVsCommitmentDays`); a null delta carries its own reason and the card
 * says nothing rather than guessing (rule 119).
 */
export type SlipCard =
  | { kind: 'none' }
  | { kind: 'past'; days: number }
  | { kind: 'within'; days: number };

export function slipCard(
  mc: Pick<MonteCarloResult, 'p80DeltaVsCommitmentDays'> | undefined,
): SlipCard {
  const d = mc?.p80DeltaVsCommitmentDays;
  if (d === undefined || d === null) return { kind: 'none' };
  return d > 0 ? { kind: 'past', days: d } : { kind: 'within', days: Math.abs(d) };
}

/** One running sprint in words. Every figure in it is the server's. */
export interface SprintRowItem {
  id: string;
  title: string;
  /** Time left, or that it ended and is still open. */
  timing: string;
  overdue: boolean;
  /** Scope added since the start, and what is still waiting to be accepted. */
  scope: string[];
  goal: string;
  /** The Board on this sprint, or null when the Agile area is off. */
  to: string | null;
}

export type ProjectSprints =
  | { kind: 'running'; label: IterationLabelForms; items: SprintRowItem[] }
  | { kind: 'none'; label: IterationLabelForms; to: string }
  /** On the program's list but not this person's project, so the server sent no sprint. */
  | { kind: 'not_member'; label: IterationLabelForms };

export interface ProjectRow {
  id: string;
  name: string;
  to: string;
  /** The server's band word, or null when the health summary has no row for it. */
  health: string | null;
  atRisk: number | null;
  overdue: number | null;
  /** Null says nothing about sprints: a waterfall project, or a fact not loaded. */
  sprints: ProjectSprints | null;
}

const items = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`;

function sprintItem(
  s: RunningSprint,
  label: IterationLabelForms,
  boardPath: string | null,
): SprintRowItem {
  const named = s.name.toLowerCase().includes(label.lower.toLowerCase());
  const timing = s.endedNotClosed
    ? `ended ${fmtUtcShort(s.finishDate)}, still open`
    : s.daysLeft === null
      ? `ends ${fmtUtcShort(s.finishDate)}`
      : s.daysLeft === 0
        ? 'last day'
        : `${s.daysLeft} ${s.daysLeft === 1 ? 'day' : 'days'} left`;
  return {
    id: s.id,
    title: named ? s.name : `${label.singular}: ${s.name}`,
    timing,
    overdue: s.endedNotClosed,
    scope: [
      s.addedAfterStart === 0
        ? 'nothing added after start'
        : `${items(s.addedAfterStart)} added after start`,
      ...(s.pendingAdditions > 0 ? [`${items(s.pendingAdditions)} waiting to be accepted`] : []),
    ],
    goal: s.goal.trim(),
    to: boardPath && `${boardPath}?sprint=${encodeURIComponent(s.id)}`,
  };
}

/** What a row says about sprints. Null is silence, never "none running". */
export function projectSprints(
  project: Project,
  state: ProjectSprintState | null | undefined,
  isPathOff: (path: string) => boolean,
): ProjectSprints | null {
  const board = projectPath(project, 'board');
  const boardOff = isPathOff(board);
  if (state) {
    const label = iterationLabelForms(state.iterationLabel);
    if (state.activeSprints.length > 0) {
      return {
        kind: 'running',
        label,
        items: state.activeSprints.map((s) => sprintItem(s, label, boardOff ? null : board)),
      };
    }
    // With the Agile area off, nobody here plans sprints: a missing one is not news.
    return boardOff ? null : { kind: 'none', label, to: board };
  }
  // `myRole` is null only when the server says this person is not on the project.
  if (state === undefined && project.myRole === null && !boardOff) {
    if ((project.effectiveMethodology ?? project.methodology) === 'WATERFALL') return null;
    return { kind: 'not_member', label: iterationLabelForms(project.effectiveIterationLabel) };
  }
  return null;
}

/**
 * Join the program roster with the health summary by id. Order is the server's, never
 * by sprint. `sprints` is given only by the home that shows them (the delivery home).
 */
export function projectRows(
  projects: ReadonlyArray<Project> | undefined,
  health: ReadonlyArray<ProjectHealthRow> | undefined,
  sprints?: { isPathOff: (path: string) => boolean },
): ProjectRow[] {
  const facts = new Map((health ?? []).map((h) => [h.id, h]));
  return (projects ?? []).map((p) => {
    const row = facts.get(p.id);
    return {
      id: p.id,
      name: p.name,
      to: projectPath(p),
      health: row ? HEALTH_BAND_LABEL[row.healthBand] : null,
      atRisk: p.atRiskCount ?? null,
      overdue: p.overdueCount ?? null,
      sprints: sprints ? projectSprints(p, row?.sprintState, sprints.isPathOff) : null,
    };
  });
}
