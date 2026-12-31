import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { apiClient } from '@/api/client';
import { CheckIcon } from '@/components/Icons';
import type { CapacitySource } from '@/features/resource/resourceUtils';
import { fmtUtcShort } from '@/lib/formatUtcDate';

/** One row of `GET /projects/:id/attention/`, shared by both project Overviews. */
export interface AttentionItem {
  severity: 'critical' | 'warning' | 'info';
  type: 'critical_task_late' | 'unassigned_approaching' | 'baseline_drift' | 'overallocation';
  task_id: string | null;
  task_name: string;
  assignee_name: string | null;
  date: string | null;
  detail: string;
  link_target: unknown;
  /** `overallocation` items only, null on the rest: the load, its day, and the capacity it exceeds. */
  peak_units?: string | null;
  peak_date?: string | null;
  max_units?: string | null;
  max_units_source?: CapacitySource | null;
}

export function useProjectAttention(projectId: string | undefined) {
  return useQuery<AttentionItem[]>({
    queryKey: ['project-attention', projectId],
    queryFn: async () => {
      const res = await apiClient.get<{ items: AttentionItem[] }>(
        `/projects/${projectId}/attention/`,
      );
      // A payload without `items` is an empty list, not a query error.
      return res.data.items ?? [];
    },
    enabled: !!projectId,
  });
}

// The Overview task-list panels (Attention, My tasks, Critical path) each render
// task rows that must drill into the task's full-page detail view — the same
// `/projects/:id/tasks/:taskId` route the KPI "Next milestone" card already links
// to via `KpiCard`. The affordance mirrors that card: rule-4 focus ring, rule-181
// hover-lift via border + translate (never a shadow, rule 1), and a rule-5 44px
// touch-target floor. A row whose task id is unknown (e.g. an overallocation
// attention item spanning no single task) stays a non-interactive static read.
export const TASK_ROW_LINK_CLASS =
  'transition-[transform,border-color] motion-safe:hover:-translate-y-px ' +
  'hover:border-brand-primary/60 focus-visible:outline-none focus-visible:ring-2 ' +
  'focus-visible:ring-brand-primary focus-visible:ring-offset-1';

export function taskDetailPath(projectId: string, taskId: string): string {
  return `/projects/${projectId}/tasks/${taskId}`;
}

// ---------------------------------------------------------------------------
// Attention panel
// ---------------------------------------------------------------------------

const ATTENTION_ICONS: Record<AttentionItem['type'], string> = {
  critical_task_late: '🔴',
  unassigned_approaching: '🟡',
  baseline_drift: '🟠',
  overallocation: '🟡',
};

interface AttentionPanelProps {
  items: AttentionItem[];
  projectId: string;
}

// Severity dot colors mirror the design mockup (mockups-pages.jsx OverviewBody
// attention rows). The icon glyph remains as a screen-reader-friendly fallback
// when the severity color alone could fail WCAG 1.4.1.
const SEVERITY_DOT_CLASS: Record<AttentionItem['severity'], string> = {
  critical: 'bg-semantic-critical',
  warning: 'bg-semantic-at-risk',
  info: 'bg-brand-primary',
};

/** The server's attention rows, or a plain statement that there are none. */
export function AttentionPanel({ items, projectId }: AttentionPanelProps) {
  if (items.length === 0) {
    return (
      <div
        className="flex items-center gap-2 px-4 py-3 rounded-card border border-semantic-on-track/30
          bg-semantic-on-track-bg text-sm text-semantic-on-track"
        role="status"
      >
        <CheckIcon className="inline-block h-3 w-3 align-[-0.125em]" aria-hidden="true" />
        No items need attention right now.
      </div>
    );
  }

  // Grid card styling is shared by the interactive (linked) and static (no
  // task_id) forms so the two read identically apart from the link affordance.
  const cardClass =
    'grid grid-cols-[10px_1fr_auto] gap-3 items-start px-4 py-3 rounded-card ' +
    'border border-neutral-border bg-neutral-surface-raised text-sm min-h-[44px]';

  return (
    <ul className="flex flex-col gap-2" aria-label="Items needing attention">
      {items.map((item, i) => {
        const body = (
          <>
            {/* Severity dot — colour conveys severity, aria-label conveys severity in words */}
            <span
              className={`mt-1.5 w-2.5 h-2.5 rounded-full ${SEVERITY_DOT_CLASS[item.severity]}`}
              role="img"
              aria-label={`${item.severity} severity`}
            />
            <span className="flex flex-col min-w-0">
              <span className="text-neutral-text-primary truncate flex items-center gap-1.5">
                <span aria-hidden="true" className="text-xs">
                  {ATTENTION_ICONS[item.type]}
                </span>
                {item.task_name}
              </span>
              <span className="text-xs text-neutral-text-secondary">{item.detail}</span>
            </span>
            {item.date && (
              <span className="text-xs text-neutral-text-secondary tppm-mono whitespace-nowrap pt-0.5">
                {fmtUtcShort(item.date)}
              </span>
            )}
          </>
        );

        // A single task can surface under more than one attention type
        // (e.g. critical_task_late AND baseline_drift), so task_id alone is
        // not unique — compose type + index in so keys never collide.
        return (
          <li key={`${item.task_id ?? 'none'}-${item.type}-${i}`}>
            {item.task_id ? (
              <Link
                to={taskDetailPath(projectId, item.task_id)}
                aria-label={`${item.task_name}: ${item.detail}. View task.`}
                className={`${cardClass} ${TASK_ROW_LINK_CLASS}`}
              >
                {body}
              </Link>
            ) : (
              <div className={cardClass}>{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
