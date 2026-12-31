import { useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { usePinned } from '@/hooks/usePins';
import { usePrograms } from '@/hooks/usePrograms';
import { useSearchableProjects } from '@/hooks/useSearchableProjects';
import { programPath, projectPath } from '@/lib/refPath';

/** Where the full-page Work list lives. The rail, the phone bar and the flyout's "All work" all point here. */
export const WORK_PATH = '/work';

/** Personal pins the rail shows under the five destinations; the design caps it at seven. */
export const MAX_RAIL_PINS = 7;

/** The Work page with its pins in arranging mode; the rail's Arrange link points here. */
export const ARRANGE_PARAM = 'arrange';
export const ARRANGE_PINS_PATH = `${WORK_PATH}?${ARRANGE_PARAM}=pins`;

/** A pinned project or program; `id` is what the reorder endpoint takes. */
export interface PinnedRow {
  key: string;
  id: string;
  label: string;
  to: string;
}

export interface WorkRow {
  key: string;
  label: string;
  /** Null for a program this person cannot open: it heads its projects as plain text (#558). */
  to: string | null;
  indent?: boolean;
  /** Set on a program row; the tree page uses it to collapse children. */
  kind?: 'program' | 'project';
  /** The program row's key, on a project row nested under it. */
  parentKey?: string;
}

export interface WorkRowsInput {
  q: string;
  pins: ReadonlyArray<{
    kind: 'project' | 'program';
    id: string;
    name: string;
    code: string | null;
  }>;
  programs: ReadonlyArray<{
    id: string;
    name: string;
    code?: string | null;
    /** Null = a WORKSPACE program the caller is not in; its pages refuse them (ADR-1434). */
    my_role?: number | null;
  }>;
  projects: ReadonlyArray<{
    id: string;
    name: string;
    code?: string;
    programId: string | null;
    programName?: string | null;
    canOpenProgram?: boolean;
  }>;
}

/**
 * The programs to show as headings: the listed ones, then any that only a project row
 * knows about. `GET /programs/` leaves out a program the person is not a member of, and
 * without this its projects would be missing from the page altogether (#558).
 */
function programHeadings({ programs, projects }: WorkRowsInput) {
  const headings = new Map(
    programs.map((p) => [
      p.id,
      { id: p.id, name: p.name, to: p.my_role === null ? null : programPath(p, 'overview') },
    ]),
  );
  for (const { programId, programName, canOpenProgram } of projects) {
    if (!programId || !programName || headings.has(programId)) continue;
    headings.set(programId, {
      id: programId,
      name: programName,
      to: canOpenProgram ? programPath({ id: programId }, 'overview') : null,
    });
  }
  return headings;
}

/**
 * The pinned, program and project rows the Work flyout AND the full-page Work
 * list show, already filtered by `q`. One function feeds both surfaces so their
 * data, filtering and ordering cannot drift: pins first, then each program with
 * its matching projects, then projects with no program to name. A program stays when only a
 * child matches; a matching program with no matching child shows alone.
 */
export function workRows(input: WorkRowsInput): { pinned: PinnedRow[]; programs: WorkRow[] } {
  const needle = input.q.trim().toLowerCase();
  const matches = (name: string) => needle === '' || name.toLowerCase().includes(needle);
  const pinned = input.pins
    .filter((p) => matches(p.name))
    .map((p) => ({
      key: `pin:${p.kind}:${p.id}`,
      id: p.id,
      label: p.name,
      to:
        p.kind === 'program'
          ? programPath({ id: p.id, code: p.code }, 'overview')
          : projectPath({ id: p.id, code: p.code }),
    }));
  const programs: WorkRow[] = [];
  const headings = programHeadings(input);
  for (const program of headings.values()) {
    const children = input.projects.filter((pr) => pr.programId === program.id && matches(pr.name));
    if (!matches(program.name) && children.length === 0) continue;
    const key = `program:${program.id}`;
    programs.push({
      key,
      label: program.name,
      to: program.to,
      kind: 'program',
    });
    for (const pr of children) {
      programs.push({
        key: `project:${pr.id}`,
        label: pr.name,
        to: projectPath(pr),
        indent: true,
        kind: 'project',
        parentKey: key,
      });
    }
  }
  const standalone = input.projects.filter(
    (pr) => !(pr.programId && headings.has(pr.programId)) && matches(pr.name),
  );
  for (const pr of standalone) {
    programs.push({
      key: `project:${pr.id}`,
      label: pr.name,
      to: projectPath(pr),
      kind: 'project',
    });
  }
  return { pinned, programs };
}

/**
 * Reads pins, programs and projects and returns the filtered rows plus the
 * loading/failed state. The only hook either Work surface calls for data.
 */
export function useWorkModel(q: string) {
  const queryClient = useQueryClient();
  const { data: pins } = usePinned();
  const programsQuery = usePrograms();
  const projectsQuery = useSearchableProjects(q);
  const rows = useMemo(
    () =>
      workRows({
        q,
        pins: pins ?? [],
        programs: programsQuery.data ?? [],
        projects: projectsQuery.data ?? [],
      }),
    [q, pins, programsQuery.data, projectsQuery.data],
  );
  const refetch = () => {
    void programsQuery.refetch();
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
  };
  return {
    rows,
    /** Every listed project, unfiltered, for the groupings other than by program. */
    projects: projectsQuery.data ?? [],
    loading: programsQuery.isLoading || projectsQuery.isLoading,
    failed: Boolean(programsQuery.error ?? projectsQuery.error),
    refetch,
    /** Set when the project list is cut off; typing searches the rest. */
    cutoff: projectsQuery.cutoff,
    /** True when the person has no programs and no projects at all (not merely a filter with no hits). */
    isEmpty: (programsQuery.data?.length ?? 0) === 0 && (projectsQuery.data?.length ?? 0) === 0,
  };
}
