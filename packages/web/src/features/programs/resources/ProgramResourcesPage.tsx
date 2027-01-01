import { BOOKINGS_NOT_COUNTED } from '@/features/resource/BookingsNotCounted';
import { OverallocBadge } from '@/components/Overalloc';
import { KindTile } from '@/features/resources/KindTile';
import { tasksAtOnce, tileKind } from '@/features/resources/resourceKind';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { useMemo } from 'react';
import { useProgramId } from '@/hooks/useProgramId';
import {
  useProgramResourceContention,
  type ProgramAllocationResource,
  type ProgramAllocationTask,
} from '@/hooks/useProgramResourceContention';
import {
  defaultWindow,
  detectOverallocatedAssignments,
  detectOverallocationWeekRange,
  taskSpanStart,
} from '@/features/resource/resourceUtils';
import { AllocationTruncationNotice } from '@/features/resource/AllocationTruncationNotice';
import { PermissionDeniedNotice } from '@/features/resource/PermissionDeniedNotice';

/**
 * Within-program resource contention view (#1149).
 *
 * Surfaces people over-allocated across the **sibling projects of one program**
 * in overlapping windows — the contention the GA-launch sample program
 * deliberately creates. Reads the Scheduler+ `resource-contention` endpoint and
 * reuses the per-project allocation math (ADR-0031, client-side detection):
 * `detectOverallocatedAssignments` flags the spans, `detectOverallocationWeekRange`
 * labels the window.
 *
 * This is OSS, within-program **visibility** only — it shows contention, it does
 * not level resources or cross a program boundary.
 */
export function ProgramResourcesPage() {
  const programId = useProgramId();
  // Window is stable within a session (defaultWindow is ±4 weeks from today);
  // memoize so the query key doesn't churn each render.
  const window_ = useMemo(() => defaultWindow(), []);
  const { data, status } = useProgramResourceContention(programId ?? undefined, {
    start: window_.start,
    end: window_.end,
  });

  return (
    <div className="px-6 py-5 max-w-4xl">
      <header className="mb-4">
        <h1 className="text-lg font-semibold text-neutral-text-primary m-0">Resource contention</h1>
        <p className="mt-1 text-sm text-neutral-text-secondary">
          Resources assigned across more than one of this program&rsquo;s projects in overlapping
          windows. Over-allocation is any resource above its capacity on a given day.
        </p>
        <p className="mt-1 text-xs text-neutral-text-secondary">
          Reads resource assignments only; work held only by an assignee is not shown.{' '}
          {BOOKINGS_NOT_COUNTED}
        </p>
      </header>

      {status === 'loading' && (
        <p role="status" className="text-sm text-neutral-text-secondary">
          Loading contention…
        </p>
      )}

      {status === 'forbidden' && <PermissionDeniedNotice />}

      {status === 'schedule-not-run' && (
        <div
          role="status"
          className="rounded-card border border-neutral-border bg-neutral-surface-sunken px-4 py-6 text-center text-sm text-neutral-text-secondary"
        >
          No project in this program has a computed schedule yet. Run the scheduler on a member
          project to see resource contention across the program.
        </div>
      )}

      {status === 'error' && (
        <div
          role="alert"
          className="rounded-card border border-semantic-critical/30 bg-semantic-critical-bg px-4 py-3 text-sm text-semantic-critical"
        >
          Couldn&rsquo;t load resource contention. Try again.
        </div>
      )}

      {status === 'success' && data?.truncated && (
        <AllocationTruncationNotice
          resourceCount={data.resource_count}
          shownCount={data.resources.length}
          // This page has no window nav and no resource filter, so it cannot
          // offer the remedy the per-project timeline offers (web rule 409).
          // Point at the surface that can, rather than naming a control that is
          // not here.
          remedy="This page has no filters yet — open a member project's Resources view, which can narrow the window and search by name."
        />
      )}

      {status === 'success' && data && (
        <ContentionList resources={data.resources} truncated={data.truncated} />
      )}
    </div>
  );
}

function ContentionList({
  resources,
  truncated,
}: {
  resources: ProgramAllocationResource[];
  truncated: boolean;
}) {
  // Contended people first (the point of the view), then the server's
  // alphabetical order is preserved by the stable sort.
  const rows = useMemo(() => {
    return resources
      .map((r) => {
        const max = Number(r.max_units);
        const overSet = detectOverallocatedAssignments(r.tasks, r);
        const weekRange = detectOverallocationWeekRange(r.tasks, r);
        return { resource: r, max, overSet, weekRange };
      })
      .sort((a, b) => Number(b.weekRange !== null) - Number(a.weekRange !== null));
  }, [resources]);

  if (rows.length === 0) {
    // An empty list under `truncated` means the cap dropped everything at the
    // resource boundary (ADR-1118), not that nobody is assigned. The truncation
    // notice above already states that; repeating the opposite here would
    // contradict it on the same screen.
    if (truncated) return null;
    return (
      <div
        role="status"
        className="rounded-card border border-neutral-border bg-neutral-surface-sunken px-4 py-6 text-center text-sm text-neutral-text-secondary"
      >
        No resource is assigned across this program&rsquo;s projects in the current window.
      </div>
    );
  }

  return (
    <ul className="flex flex-col gap-3 p-0 m-0 list-none">
      {rows.map(({ resource, max, overSet, weekRange }) => (
        <ResourceCard
          key={resource.id}
          resource={resource}
          maxUnits={max}
          overSet={overSet}
          weekRange={weekRange}
        />
      ))}
    </ul>
  );
}

function ResourceCard({
  resource,
  maxUnits,
  overSet,
  weekRange,
}: {
  resource: ProgramAllocationResource;
  maxUnits: number;
  overSet: Set<string>;
  weekRange: string | null;
}) {
  const byProject = useMemo(() => groupByProject(resource.tasks), [resource.tasks]);
  const capacityPct = Math.round(maxUnits * 100);

  return (
    <li className="rounded-card border border-neutral-border bg-neutral-surface p-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-baseline gap-2 min-w-0">
          <KindTile kind={resource.resource_kind} size={22} />
          <span className="font-medium text-neutral-text-primary truncate">{resource.name}</span>
          <span className="tppm-mono text-xs text-neutral-text-secondary">
            {tileKind(resource.resource_kind) ? tasksAtOnce(maxUnits) : `${capacityPct}% capacity`}
          </span>
        </div>
        {weekRange !== null && (
          <span
            role="img"
            className="inline-flex items-center gap-1 text-xs font-semibold text-semantic-critical"
            aria-label={`Over-allocated in ${weekRange}`}
          >
            <OverallocBadge variant="glyph" />
            Over-allocated · <span className="tppm-mono">{weekRange}</span>
          </span>
        )}
      </div>

      <div className="mt-3 flex flex-col gap-2">
        {byProject.map((grp) => (
          <div key={grp.projectId} className="flex flex-col gap-1">
            <div className="text-xs font-semibold tracking-wide uppercase text-neutral-text-secondary">
              {grp.projectName}
            </div>
            <ul className="flex flex-col gap-0.5 p-0 m-0 list-none">
              {grp.tasks.map((t) => {
                const over = overSet.has(t.assignment_id);
                return (
                  <li
                    key={t.assignment_id}
                    className="flex items-center justify-between gap-3 text-sm"
                  >
                    <span className="truncate text-neutral-text-primary">
                      {over && (
                        <span className="text-semantic-critical mr-1">
                          <OverallocBadge variant="glyph" />
                          <span className="sr-only">contributes to over-allocation: </span>
                        </span>
                      )}
                      {t.name}
                    </span>
                    <span className="tppm-mono text-xs text-neutral-text-secondary shrink-0">
                      {formatUnits(t.units)} · {formatSpan(t)}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
    </li>
  );
}

interface ProjectGroup {
  projectId: string;
  projectName: string;
  tasks: ProgramAllocationTask[];
}

function groupByProject(tasks: ProgramAllocationTask[]): ProjectGroup[] {
  const map = new Map<string, ProjectGroup>();
  for (const t of tasks) {
    let grp = map.get(t.project_id);
    if (!grp) {
      grp = { projectId: t.project_id, projectName: t.project_name, tasks: [] };
      map.set(t.project_id, grp);
    }
    grp.tasks.push(t);
  }
  return [...map.values()];
}

function formatUnits(units: string): string {
  // "1.00" → "100%", "0.50" → "50%"
  return `${Math.round(Number.parseFloat(units) * 100)}%`;
}

function formatSpan(t: ProgramAllocationTask): string {
  // ADR-0752 / #2677: render the task's SPAN (scheduled_start..early_finish),
  // not early_start's remaining-work window — otherwise reporting progress on
  // an in-progress task would misreport its cross-project contention window.
  const spanStart = taskSpanStart(t);
  if (!spanStart || !t.early_finish) return 'unscheduled';
  return `${fmtUtcShort(spanStart)}–${fmtUtcShort(t.early_finish)}`;
}
