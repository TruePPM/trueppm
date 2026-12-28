import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { LoadingSkeleton } from '@/components/LoadingSkeleton';
import { PinToggle } from '@/components/PinToggle';
import { QueryErrorState } from '@/components/QueryErrorState';
import { useProjectsHealthSummary } from '@/hooks/useProjectsHealthSummary';
import { isMemberProject } from '@/lib/projectMembership';
import { programPath, projectPath } from '@/lib/refPath';
import {
  groupByStatus,
  matchingProjects,
  type GroupableProject,
  type ProjectGroup,
} from './workGrouping';

const FOCUS = 'focus:outline-none focus:ring-2 focus:ring-p1-focus focus:ring-inset';

/**
 * One project: its name, its program, and a pin when this person can pin it (a member).
 *
 * The program is a link only when the server says this person can open it (#558).
 * Project membership does not reach the program, so the name alone promises nothing.
 */
function ProjectRow({ project }: { project: GroupableProject }) {
  const { programId, programName } = project;
  const program = 'max-w-[40%] shrink-0 truncate text-xs text-p1-text-3';
  return (
    <li className="group flex h-11 items-center gap-2 rounded-md pl-3 pr-1 hover:bg-p1-surface-2">
      <Link
        to={projectPath(project)}
        className={`flex h-11 min-w-0 flex-1 items-center rounded-md text-sm text-p1-text-1 no-underline ${FOCUS}`}
      >
        <span className="truncate">{project.name}</span>
      </Link>
      {programName &&
        (programId && project.canOpenProgram ? (
          <Link
            to={programPath({ id: programId }, 'overview')}
            aria-label={`Program ${programName}`}
            className={`${program} rounded-md leading-[44px] hover:text-p1-text-1 hover:underline ${FOCUS}`}
          >
            {programName}
          </Link>
        ) : (
          <span className={program}>{programName}</span>
        ))}
      {isMemberProject(project) && (
        <PinToggle
          kind="project"
          id={project.id}
          name={project.name}
          pinned={project.isPinned ?? false}
          size="sm"
        />
      )}
    </li>
  );
}

/** `counted` is for groups that are not health bands: see {@link ProjectsByStatus}. */
function Groups({
  groups,
  empty,
  counted = false,
}: {
  groups: ProjectGroup[];
  empty: string;
  counted?: boolean;
}) {
  if (groups.length === 0) return <p className="px-3 py-4 text-sm text-p1-text-3">{empty}</p>;
  return groups.map((group) => (
    <section key={group.key} aria-labelledby={`work-group-${group.key}`}>
      <h2
        id={`work-group-${group.key}`}
        className="px-3 pb-1 pt-4 text-xs font-medium text-p1-text-3"
      >
        {counted ? `${group.label} · ${group.projects.length}` : group.label}
      </h2>
      <ul>
        {group.projects.map((project) => (
          <ProjectRow key={project.id} project={project} />
        ))}
      </ul>
    </section>
  ));
}

interface GroupedProps {
  projects: ReadonlyArray<GroupableProject>;
  q: string;
}

const emptyCopy = (q: string) => (q.trim() ? 'Nothing matches.' : 'No projects yet.');

/**
 * Projects by the server's health band.
 *
 * No group says how many projects it holds. This list spans programs, and a count per
 * band across programs is an Enterprise read (ADR-1464 section 5).
 */
export function ProjectsByStatus({ projects, q }: GroupedProps) {
  const { data, isLoading, error, refetch } = useProjectsHealthSummary();
  const bands = useMemo(() => new Map((data ?? []).map((r) => [r.id, r.healthBand])), [data]);
  if (isLoading) return <LoadingSkeleton label="Loading status…" variant="rows" rows={5} />;
  if (error) {
    return (
      <QueryErrorState variant="inline" message="Couldn't load project status." onRetry={refetch} />
    );
  }
  return (
    <Groups groups={groupByStatus(matchingProjects(projects, q), bands)} empty={emptyCopy(q)} />
  );
}

/**
 * What is left below the Pinned section.
 *
 * A row pinned from here stays put until the next visit (ADR-0627 §D14): removing it at
 * once would slide another row under the pointer and drop keyboard focus.
 */
export function ProjectsNotPinned({ projects, q }: GroupedProps) {
  const [pinnedAtOpen] = useState(
    () => new Set(projects.filter((p) => p.isPinned).map((p) => p.id)),
  );
  const rest = matchingProjects(projects, q).filter((p) => !(p.isPinned && pinnedAtOpen.has(p.id)));
  const groups = rest.length > 0 ? [{ key: 'rest', label: 'Everything else', projects: rest }] : [];
  return (
    <Groups
      counted
      groups={groups}
      empty={q.trim() ? 'Nothing else matches.' : 'Everything is pinned.'}
    />
  );
}
