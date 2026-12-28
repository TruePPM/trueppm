import type { Project } from '@/types';
import { HEALTH_BAND_LABEL, type HealthBand } from '@/lib/healthBand';

/** How the Work page groups its projects (#3893, ADR-1740). `program` is the tree. */
export type WorkGrouping = 'program' | 'status' | 'pinned';

export const WORK_GROUPINGS: ReadonlyArray<{ value: WorkGrouping; label: string }> = [
  { value: 'program', label: 'Program' },
  { value: 'status', label: 'Status' },
  { value: 'pinned', label: 'Pinned' },
];

const PREF_KEY = 'trueppm.work.grouping';

/** The grouping this browser last used. Unreadable storage reads as the default. */
export function readWorkGrouping(): WorkGrouping {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    return WORK_GROUPINGS.find((g) => g.value === raw)?.value ?? 'program';
  } catch {
    return 'program';
  }
}

/** Remember the grouping in this browser. No-op when storage is unavailable. */
export function writeWorkGrouping(value: WorkGrouping): void {
  try {
    localStorage.setItem(PREF_KEY, value);
  } catch {
    // Storage unavailable: the choice lasts for this visit only.
  }
}

export type GroupableProject = Pick<
  Project,
  | 'id'
  | 'name'
  | 'code'
  | 'programId'
  | 'programName'
  | 'canOpenProgram'
  | 'isPinned'
  | 'lifecycle'
  | 'myRole'
>;

export interface ProjectGroup {
  key: string;
  label: string;
  projects: GroupableProject[];
}

/** Projects whose name matches the search box, in the order given. */
export function matchingProjects(
  projects: ReadonlyArray<GroupableProject>,
  q: string,
): GroupableProject[] {
  const needle = q.trim().toLowerCase();
  return projects.filter((p) => p.name.toLowerCase().includes(needle));
}

// Every band, or a project wearing the missing one drops out of the grouping altogether.
const BAND_ORDER = Object.keys({
  critical: 0,
  at_risk: 0,
  on_track: 0,
  not_computable: 0,
} satisfies Record<HealthBand, 0>) as HealthBand[];

/**
 * Projects under the server's health band, worst first, with empty groups left out.
 *
 * `bands` is `health-summary`'s answer and is never filled in here. The summary leaves out
 * drafts, archived projects and projects the reader is not a member of: a draft gets its
 * own group, and the rest say "No status" rather than borrowing a band.
 */
export function groupByStatus(
  projects: ReadonlyArray<GroupableProject>,
  bands: ReadonlyMap<string, HealthBand>,
): ProjectGroup[] {
  const groups: ProjectGroup[] = [
    ...BAND_ORDER.map((band) => ({
      key: band,
      label: HEALTH_BAND_LABEL[band],
      projects: projects.filter((p) => bands.get(p.id) === band),
    })),
    {
      key: 'draft',
      label: 'Draft',
      projects: projects.filter((p) => !bands.has(p.id) && p.lifecycle === 'draft'),
    },
    {
      key: 'none',
      label: 'No status',
      projects: projects.filter((p) => !bands.has(p.id) && p.lifecycle !== 'draft'),
    },
  ];
  return groups.filter((g) => g.projects.length > 0);
}
