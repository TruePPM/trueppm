/**
 * My Work project facet (#2446): narrow the assigned list to one project.
 *
 * Deliberately one small control and not the shared filter vocabulary. My Work's
 * restraint is the feature, so it renders nothing at all unless the loaded work
 * spans two or more projects: a contributor on one project never sees a control
 * with nothing to scope.
 */
import type { MyWorkTask } from '@/hooks/useMyWork';

export interface ProjectOption {
  id: string;
  name: string;
}

/** Distinct projects in the loaded rows, ordered by name. */
export function projectOptions(tasks: MyWorkTask[]): ProjectOption[] {
  const byId = new Map<string, string>();
  for (const t of tasks) byId.set(t.project_id, t.project_name);
  return [...byId]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The project the list is actually narrowed to. A URL value that names no loaded
 * project (stale link, work finished since, or only one project left) means "all",
 * so a shared or reloaded URL can never strand the reader on an empty page.
 */
export function resolveProjectFilter(
  param: string | null,
  options: ProjectOption[],
): string | null {
  if (options.length < 2) return null;
  return options.some((o) => o.id === param) ? param : null;
}

export function MyWorkProjectFacet({
  options,
  selected,
  onChange,
}: {
  options: ProjectOption[];
  selected: string | null;
  onChange: (projectId: string | null) => void;
}) {
  if (options.length < 2) return null;
  return (
    <select
      aria-label="Filter by project"
      value={selected ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
      className="h-11 md:h-8 max-w-[14rem] rounded-control border border-neutral-border
        bg-neutral-surface px-2 text-xs text-neutral-text-primary
        focus:outline-none focus:ring-2 focus:ring-brand-primary focus:ring-offset-1"
    >
      <option value="">All projects</option>
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.name}
        </option>
      ))}
    </select>
  );
}
