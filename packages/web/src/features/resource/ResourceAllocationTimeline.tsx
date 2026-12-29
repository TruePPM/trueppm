/**
 * Resource allocation timeline view (issue #85, ADR-0031).
 *
 * DOM-based timeline: each resource is a row; assigned tasks are absolutely-
 * positioned spans whose left/width are derived from the window geometry.
 * Rows are rendered as plain DOM (virtual scroll not needed at ≤50 resources).
 *
 * Overallocation is computed client-side via detectOverallocatedAssignments().
 * Calendar-aware non-working-day exclusion is deferred to a follow-up issue.
 */
import { OverallocBadge } from '@/components/Overalloc';
import { WarningIcon } from '@/components/Icons';
import { useRef, useState } from 'react';
import { fmtUtcMedium } from '@/lib/formatUtcDate';
import {
  type AllocationResource,
  type AllocationResponse,
  parseUTCDate,
  todayISO,
  detectOverallocatedAssignments,
  detectOverallocationWeekRange,
  isoWeekNumber,
  groupByWeek,
  dateRange,
  taskSpanStart,
  MONTH_ABBR,
  type AllocationTask,
} from './resourceUtils';
import { AllocationSpan, type SpanVariant } from './AllocationSpan';
import { AllocationEditPopover } from './AllocationEditPopover';
import { KindTile } from '@/features/resources/KindTile';
import { tasksAtOnce, tileKind } from '@/features/resources/resourceKind';

interface Props {
  data: AllocationResponse;
  windowStart: string;
  windowEnd: string;
  /** Current user's resource ID — used to highlight "My allocation" row */
  currentUserResourceId?: string;
  projectId: string | undefined;
  /** Called when the user clicks "Run scheduler" in the unscheduled section. */
  onRunScheduler?: () => void;
}

interface ActiveEdit {
  assignmentId: string;
  task: AllocationTask;
  resourceId: string;
  resourceName: string;
  /** Row element ref for positioning the popover */
  anchorEl: HTMLElement;
}

// ---------------------------------------------------------------------------
// Time axis helpers
// ---------------------------------------------------------------------------

function buildMonthGroups(
  windowStart: string,
  windowEnd: string,
): Array<{ label: string; colSpan: number }> {
  const days = dateRange(windowStart, windowEnd);
  const groups: Array<{ label: string; colSpan: number }> = [];
  for (const iso of days) {
    const d = parseUTCDate(iso);
    // date_format exception: month + year axis header, no day order to honor.
    const label = `${MONTH_ABBR[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
    if (groups.length && groups.at(-1)!.label === label) {
      groups.at(-1)!.colSpan++;
    } else {
      groups.push({ label, colSpan: 1 });
    }
  }
  return groups;
}

function buildWeekColumns(
  windowStart: string,
  windowEnd: string,
): Array<{ label: string; colSpan: number }> {
  const weeks = groupByWeek(dateRange(windowStart, windowEnd));
  return weeks.map((w) => ({
    label: `W${isoWeekNumber(parseUTCDate(w.weekStart))}`,
    colSpan: w.days.length,
  }));
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

function spanFractions(
  taskStart: string,
  taskEnd: string,
  windowStart: string,
  windowEnd: string,
): { left: number; width: number } {
  const ws = parseUTCDate(windowStart).getTime();
  const we = parseUTCDate(windowEnd).getTime() + 86_400_000; // exclusive end
  const total = we - ws;
  const ts = Math.max(parseUTCDate(taskStart).getTime(), ws);
  const te = Math.min(parseUTCDate(taskEnd).getTime() + 86_400_000, we);
  return {
    left: (ts - ws) / total,
    width: Math.max(0, (te - ts) / total),
  };
}

// ---------------------------------------------------------------------------
// ResourceAllocationTimeline
// ---------------------------------------------------------------------------

// The optimistic update happens via query invalidation inside
// AllocationEditPopover, so this is a deliberate no-op. Module scope (S7721).
function handleSaved(_assignmentId: string, _newUnits: number) {
  // Nothing extra needed here.
}

export function ResourceAllocationTimeline({
  data,
  windowStart,
  windowEnd,
  currentUserResourceId,
  projectId,
  onRunScheduler,
}: Props) {
  const timelineRef = useRef<HTMLDivElement>(null);
  const [activeEdit, setActiveEdit] = useState<ActiveEdit | null>(null);
  const today = todayISO();

  const totalDays = dateRange(windowStart, windowEnd).length;
  const todayFraction = (() => {
    const ws = parseUTCDate(windowStart).getTime();
    const we = parseUTCDate(windowEnd).getTime() + 86_400_000;
    const td = parseUTCDate(today).getTime();
    if (td < ws || td > we) return null;
    return (td - ws) / (we - ws);
  })();

  const monthGroups = buildMonthGroups(windowStart, windowEnd);
  const weekColumns = buildWeekColumns(windowStart, windowEnd);

  const scheduled = data.resources.filter((r) => r.tasks.some((t) => t.early_start));
  const unscheduled = data.resources.flatMap((r) =>
    r.tasks.filter((t) => !t.early_start).map((t) => ({ resource: r, task: t })),
  );
  // `early_start` alone still gates "does this task have CPM dates at all" —
  // it and scheduled_start are populated together by the same CPM run, so
  // this presence check is unaffected by ADR-0752's remaining-work narrowing.

  function openEdit(assignmentId: string, anchorEl: HTMLElement) {
    // Find the task + resource for this assignmentId
    for (const resource of data.resources) {
      for (const task of resource.tasks) {
        if (task.assignment_id === assignmentId) {
          setActiveEdit({
            assignmentId,
            task,
            resourceId: resource.id,
            resourceName: resource.name,
            anchorEl,
          });
          return;
        }
      }
    }
  }

  function closeEdit() {
    setActiveEdit(null);
  }

  // ---------------------------------------------------------------------------
  // Render helpers
  // ---------------------------------------------------------------------------

  function renderResourceRow(resource: AllocationResource) {
    const maxUnits = Number.parseFloat(resource.max_units);
    const overloaded = detectOverallocatedAssignments(resource.tasks, resource);
    const isCurrentUser = resource.id === currentUserResourceId;
    const hasOverallocation = overloaded.size > 0;
    const availDisplay = tileKind(resource.resource_kind)
      ? tasksAtOnce(maxUnits)
      : `${Math.round(maxUnits * 100)}% available`;
    const overRange = hasOverallocation
      ? detectOverallocationWeekRange(resource.tasks, resource)
      : null;

    return (
      <div
        key={resource.id}
        className={[
          'flex border-b border-neutral-border',
          hasOverallocation ? 'bg-semantic-critical-bg' : '',
          isCurrentUser ? 'bg-brand-primary/5' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        style={{ minHeight: '44px' }}
      >
        {/* Row header */}
        <div
          className="flex-shrink-0 w-48 border-r border-neutral-border px-3 py-2 flex flex-col justify-center gap-0.5"
          style={{ minWidth: '12rem' }}
        >
          <div className="flex items-center gap-1 min-w-0">
            <KindTile kind={resource.resource_kind} size={22} />
            <span className="text-[13px] font-medium text-neutral-text-primary truncate">
              {resource.name}
            </span>
            {isCurrentUser && (
              <span className="text-xs font-bold px-1 rounded bg-brand-primary/20 text-brand-primary flex-shrink-0">
                YOU
              </span>
            )}
          </div>
          <div
            className={[
              'text-xs flex items-center gap-1 flex-wrap',
              hasOverallocation ? 'text-semantic-critical' : 'text-neutral-text-secondary',
            ].join(' ')}
          >
            {hasOverallocation && (
              <button
                type="button"
                className="relative -my-1 after:absolute after:-inset-x-2.5 after:-top-4 after:-bottom-1 inline-flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-control leading-none text-semantic-critical focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-semantic-critical focus-visible:outline-none"
                aria-label={`Jump to first overallocation for ${resource.name}`}
                title={`Jump to first overallocation for ${resource.name}`}
                onClick={() => {
                  const el = timelineRef.current?.querySelector(
                    `[data-assignment-id="${[...overloaded][0]}"]`,
                  );
                  el?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
                }}
              >
                <OverallocBadge variant="glyph" />
              </button>
            )}
            <span className="tppm-mono">{availDisplay}</span>
            {overRange && (
              <span className="text-semantic-critical font-medium tppm-mono">
                · overallocated · {overRange}
              </span>
            )}
          </div>
        </div>

        {/* Timeline track — overflow-x clips bars; overflow-y visible so popover can extend above row */}
        <div
          className="flex-1 relative"
          style={{
            overflowX: 'clip',
            overflowY: 'visible',
            backgroundImage: 'var(--tl-grid-bg)',
            backgroundSize: `${100 / totalDays}% 100%`,
          }}
        >
          {/* Today line */}
          {todayFraction !== null && (
            <div
              aria-hidden="true"
              className="absolute top-0 bottom-0 w-0.5 bg-brand-primary/50 z-10 pointer-events-none"
              style={{ left: `${todayFraction * 100}%` }}
            />
          )}

          {/* Task spans */}
          {resource.tasks
            .filter((t) => t.early_start && t.early_finish)
            .map((task) => {
              const isOver = overloaded.has(task.assignment_id);
              const units = Number.parseFloat(task.units);
              const variant: SpanVariant =
                task.status === 'COMPLETE'
                  ? 'complete'
                  : isOver
                    ? 'over'
                    : units < 1.0
                      ? 'partial'
                      : 'normal';

              // ADR-0752 / #2677: bar geometry is the task's SPAN
              // (scheduled_start..early_finish), not early_start's
              // remaining-work window — otherwise reporting progress on an
              // in-progress task shrinks or drops the bar.
              const { left, width } = spanFractions(
                taskSpanStart(task)!,
                task.early_finish!,
                windowStart,
                windowEnd,
              );

              return (
                <div
                  key={task.assignment_id}
                  data-assignment-id={task.assignment_id}
                  className="absolute inset-y-0"
                  style={{ left: `${left * 100}%`, width: `${width * 100}%` }}
                >
                  <AllocationSpan
                    task={task}
                    variant={variant}
                    leftFraction={0}
                    widthFraction={1}
                    containerWidth={timelineRef.current?.getBoundingClientRect().width ?? 600}
                    onEdit={(id) => {
                      const el = document.querySelector<HTMLElement>(
                        `[data-assignment-id="${id}"]`,
                      );
                      if (el) openEdit(id, el);
                    }}
                  />

                  {/* Popover for this span */}
                  {activeEdit?.assignmentId === task.assignment_id && (
                    <AllocationEditPopover
                      assignmentId={activeEdit.assignmentId}
                      task={activeEdit.task}
                      resourceId={activeEdit.resourceId}
                      resourceName={activeEdit.resourceName}
                      onClose={closeEdit}
                      onSaved={handleSaved}
                      projectId={projectId}
                    />
                  )}
                </div>
              );
            })}
        </div>
      </div>
    );
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <div className="flex flex-col h-full overflow-hidden" ref={timelineRef}>
      {/* Sticky axis header */}
      <div className="flex flex-shrink-0 border-b border-neutral-border bg-neutral-surface-raised sticky top-0 z-10">
        {/* Column header label */}
        <div className="flex-shrink-0 w-48 border-r border-neutral-border px-3 py-1.5 flex items-end">
          <span className="text-xs uppercase tracking-wide text-neutral-text-secondary">
            Resource
          </span>
        </div>

        {/* Month + week axis */}
        <div className="flex-1 overflow-hidden">
          {/* Month row */}
          <div className="flex text-xs font-semibold text-neutral-text-secondary">
            {monthGroups.map((m) => (
              <div
                key={m.label}
                className="border-r border-neutral-border px-1 py-0.5 truncate"
                style={{ flex: m.colSpan }}
              >
                {m.label}
              </div>
            ))}
          </div>
          {/* Week row */}
          <div className="flex text-xs text-neutral-text-secondary">
            {weekColumns.map((w, i) => (
              <div
                key={i}
                className="border-r border-neutral-border px-1 pb-0.5 truncate"
                style={{ flex: w.colSpan }}
              >
                {w.label}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Resource rows */}
      <div className="flex-1 overflow-y-auto">
        {scheduled.map((resource) => renderResourceRow(resource))}

        {/* Unscheduled section */}
        {unscheduled.length > 0 && (
          <div className="border-t-2 border-semantic-at-risk/30 bg-semantic-at-risk-bg">
            <div className="flex items-center gap-2 px-4 py-2 text-xs text-semantic-at-risk border-b border-semantic-at-risk/20">
              <WarningIcon className="inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
              <span className="font-medium">
                {unscheduled.length} unscheduled assignment
                {unscheduled.length !== 1 ? 's' : ''} — tasks with no computed dates.
              </span>
              <span className="text-neutral-text-secondary">
                Run the scheduler to place them on the timeline.
              </span>
              {onRunScheduler && (
                <button
                  type="button"
                  onClick={onRunScheduler}
                  className="ml-auto flex-shrink-0 text-xs px-2 py-1 rounded border border-semantic-at-risk/40 bg-semantic-at-risk-bg text-semantic-at-risk font-medium
                    hover:bg-semantic-at-risk/20 focus-visible:ring-2 focus-visible:ring-semantic-at-risk focus-visible:outline-none"
                >
                  Run scheduler
                </button>
              )}
            </div>
            {unscheduled.map(({ resource, task }) => (
              <div
                key={task.assignment_id}
                className="flex items-center gap-2 px-4 py-1.5 text-xs text-neutral-text-secondary border-b border-neutral-border/50"
              >
                <span className="w-2 h-2 rounded-full bg-neutral-border flex-shrink-0" />
                <span className="font-medium text-neutral-text-primary">{resource.name}</span>
                <span className="text-neutral-text-secondary">→</span>
                <span className="font-medium">{task.name}</span>
                <span className="text-neutral-text-secondary tppm-mono">
                  ({Math.round(Number.parseFloat(task.units) * 100)}%)
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Screen-reader summary */}
      <div className="sr-only" aria-live="polite" aria-atomic="true">
        {`Resource allocation timeline. ${scheduled.length} resources. `}
        {scheduled.filter((r) => {
          const over = detectOverallocatedAssignments(r.tasks, r);
          return over.size > 0;
        }).length > 0 &&
          `${
            scheduled.filter((r) => {
              const over = detectOverallocatedAssignments(r.tasks, r);
              return over.size > 0;
            }).length
          } overallocated. `}
        {`Date range ${fmtUtcMedium(windowStart)} to ${fmtUtcMedium(windowEnd)}.`}
      </div>
    </div>
  );
}
