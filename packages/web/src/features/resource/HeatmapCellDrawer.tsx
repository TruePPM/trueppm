import { useId } from 'react';
import { useQuery } from '@tanstack/react-query';
import { OverallocBadge } from '@/components/Overalloc';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { apiClient } from '@/api/client';
import { CloseIcon } from '@/components/Icons';
import { useFocusTrap } from '@/hooks/useFocusTrap';
import type { ResourceKind } from '@/api/types';
import { KindTile } from '@/features/resources/KindTile';
import { tasksAtOnce, tileKind } from '@/features/resources/resourceKind';

interface Task {
  id: string;
  name: string;
  status: string;
  early_start: string | null;
  early_finish: string | null;
  /**
   * The task's SPAN start (ADR-0752, #2677) — falls back to `early_start`
   * when null (unscheduled, or not yet recalculated since the field was
   * added). Prefer this over `early_start` for anything that renders the
   * task's date range: since ADR-0132, `early_start` alone is the
   * *remaining-work* window and narrows toward `early_finish` as
   * `percent_complete` rises.
   */
  scheduled_start: string | null;
  units: string;
  hours: number;
}

interface Props {
  projectId: string;
  resourceId: string;
  resourceName: string;
  resourceInitials: string;
  resourceColor: string;
  resourceKind?: ResourceKind;
  weekLabel: string; // e.g. "2026-W18"
  weekStart: string; // YYYY-MM-DD Monday
  weekEnd: string; // YYYY-MM-DD Sunday
  utilPct: number;
  /** The server's verdict; true at 0% when work is assigned in a week with no capacity. */
  overallocated: boolean;
  onClose: () => void;
}

// Exported for ResourceOverallocationDrawer's "Contributing tasks" section
// (#3843), which formats the same TaskViewSet `status` enum the same way.
export function statusLabel(s: string): string {
  return s
    .replaceAll('_', ' ')
    .toLowerCase()
    .replace(/^\w/, (c) => c.toUpperCase());
}

// Also the People drawer's (`PersonWeekDrawer`).
export function formatDateRange(start: string | null, end: string | null): string {
  if (!start && !end) return '—';
  const fmt = fmtUtcShort;
  if (start && end) return `${fmt(start)} → ${fmt(end)}`;
  if (start) return `from ${fmt(start)}`;
  return `until ${end ? fmt(end) : '—'}`;
}

/**
 * Slide-in drawer showing tasks assigned to a resource in a given ISO week.
 * Opens as right-side panel on desktop (≥ 768px), bottom sheet on mobile.
 */
export function HeatmapCellDrawer({
  projectId,
  resourceId,
  resourceName,
  resourceInitials,
  resourceColor,
  resourceKind,
  weekLabel,
  weekStart,
  weekEnd,
  utilPct,
  overallocated,
  onClose,
}: Props) {
  // useId, not the week label: aria-labelledby splits its value on spaces.
  const headerId = useId();

  // Fetch tasks for this resource in this week by querying the allocation endpoint
  // filtered to the resource and date window.
  const { data, isLoading } = useQuery({
    queryKey: ['heatmap-cell-tasks', projectId, resourceId, weekStart, weekEnd],
    queryFn: async () => {
      const res = await apiClient.get<{ resources: Array<{ id: string; tasks: Task[] }> }>(
        `/projects/${projectId}/resource-allocation/`,
        { params: { resource: resourceId, start: weekStart, end: weekEnd } },
      );
      return res.data.resources.find((r) => r.id === resourceId)?.tasks ?? [];
    },
    enabled: !!projectId && !!resourceId,
  });

  // Close button is first in DOM order, so the trap seats initial focus on
  // it and returns focus to the trigger on close.
  const trapRef = useFocusTrap<HTMLDivElement>(true, onClose);

  const noCapacity = overallocated && utilPct <= 100;
  const weekNum = weekLabel.includes('-W') ? `W${weekLabel.split('-W')[1]}` : weekLabel;

  return (
    <>
      {/* Backdrop */}
      <div className="fixed inset-0 z-40 bg-neutral-overlay" aria-hidden="true" onClick={onClose} />

      {/* Drawer panel */}
      <div
        ref={trapRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={headerId}
        tabIndex={-1}
        className={[
          'fixed z-50 bg-neutral-surface border-neutral-border flex flex-col focus:outline-none',
          // Desktop: right-side panel; Mobile: bottom sheet
          'inset-y-0 right-0 w-full sm:w-[480px] border-l',
          'md:inset-y-0 md:bottom-auto',
          // Mobile bottom-sheet overrides
          'max-md:inset-x-0 max-md:top-auto max-md:bottom-0 max-md:h-[75vh]',
          'max-md:rounded-t-card max-md:border-l-0 max-md:border-t',
        ].join(' ')}
      >
        {/* Drag handle (mobile only) */}
        <div className="md:hidden flex justify-center pt-3 pb-1 shrink-0">
          <div className="w-10 h-1 rounded-full bg-neutral-border" aria-hidden="true" />
        </div>

        {/* Header */}
        <div className="flex items-center gap-3 px-5 py-4 border-b border-neutral-border shrink-0">
          {tileKind(resourceKind) ? (
            <KindTile kind={resourceKind} size={36} />
          ) : (
            <div
              className="w-9 h-9 rounded-full flex items-center justify-center text-xs font-semibold text-white shrink-0"
              style={{ backgroundColor: resourceColor }}
              aria-hidden="true"
            >
              {resourceInitials}
            </div>
          )}
          <div className="flex-1 min-w-0">
            <h2 id={headerId} className="text-sm font-semibold text-neutral-text-primary truncate">
              {resourceName}
            </h2>
            <p className="text-xs text-neutral-text-secondary tppm-mono">
              {weekNum} · {formatDateRange(weekStart, weekEnd)}
            </p>
          </div>
          {overallocated && (
            <OverallocBadge
              value={noCapacity ? 'No capacity' : `${utilPct}% over`}
              className="shrink-0"
            />
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="Close drawer"
            className="shrink-0 p-1 rounded text-neutral-text-secondary hover:text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-primary focus-visible:ring-offset-1"
          >
            <CloseIcon className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto">
          {isLoading ? (
            <div className="p-5 space-y-3">
              {[1, 2, 3].map((i) => (
                <div
                  key={i}
                  className="h-16 rounded border border-neutral-border motion-safe:animate-pulse bg-neutral-surface-raised"
                />
              ))}
            </div>
          ) : !data || data.length === 0 ? (
            <div
              className="flex items-center justify-center h-full text-sm text-neutral-text-secondary py-12"
              role="status"
            >
              No assignments for {resourceName} in {weekNum}.
            </div>
          ) : (
            <ul className="divide-y divide-neutral-border">
              {data.map((task) => (
                <li key={task.id} className="px-5 py-4">
                  <p className="text-sm font-medium text-neutral-text-primary">{task.name}</p>
                  <p className="mt-0.5 text-xs text-neutral-text-secondary tppm-mono">
                    {tileKind(resourceKind)
                      ? tasksAtOnce(Number.parseFloat(task.units))
                      : `${task.hours.toFixed(1)}h · ${task.units}×`}{' '}
                    · <span className="capitalize">{statusLabel(task.status)}</span>
                  </p>
                  <p className="mt-0.5 text-xs text-neutral-text-disabled tppm-mono">
                    {formatDateRange(task.scheduled_start ?? task.early_start, task.early_finish)}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Footer — over-allocation delta */}
        {overallocated && data && data.length > 0 && (
          <div className="px-5 py-3 border-t border-neutral-border bg-semantic-critical-bg shrink-0">
            <p className="text-xs text-semantic-critical tppm-mono">
              {noCapacity
                ? 'Assigned with no capacity this week'
                : `${utilPct - 100}% above capacity this week`}
            </p>
          </div>
        )}
      </div>
    </>
  );
}
