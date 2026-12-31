import type { ResourceKind } from '@/api/types';
import type { Task, TaskStatus } from '@/types';
import { fmtUtcShort } from '@/lib/formatUtcDate';
import { Tooltip } from '@/components/Tooltip';
import { NonHumanTile } from '@/components/page2/NonHumanTile';
import { nameWithKind, tileKind } from '@/features/resources/resourceKind';

/**
 * Fill color for a task's progress bar: critical tasks read red, completed
 * tasks read green, everything else uses the brand primary. Shared by the
 * Flat/Grouped `TaskRow` and the Outline `OutlineRow` so the two stay in sync.
 */
export function progressBarColor(task: Pick<Task, 'isCritical' | 'isComplete'>): string {
  if (task.isCritical) return 'bg-semantic-critical';
  if (task.isComplete) return 'bg-semantic-on-track';
  return 'bg-brand-primary';
}

export const STATUS_LABEL: Record<TaskStatus, string> = {
  BACKLOG: 'Backlog',
  NOT_STARTED: 'Not started',
  IN_PROGRESS: 'In progress',
  REVIEW: 'Review',
  ON_HOLD: 'On hold',
  COMPLETE: 'Done',
};

const STATUS_CLS: Record<TaskStatus, string> = {
  BACKLOG: 'border-neutral-border text-neutral-text-secondary',
  NOT_STARTED: 'border-neutral-border text-neutral-text-secondary',
  IN_PROGRESS: 'border-brand-primary/50 text-brand-primary',
  REVIEW: 'border-brand-accent/50 text-brand-accent-dark',
  ON_HOLD: 'border-semantic-warning/50 text-semantic-warning',
  COMPLETE: 'border-semantic-on-track/50 text-semantic-on-track',
};

/** True when the server computes this row's status (rolled up, or none) — it has no edit control. */
export function isStatusComputed(task: Pick<Task, 'statusSource'>): boolean {
  return task.statusSource === 'derived' || task.statusSource === 'none';
}

/**
 * Accessible-name completion for a rolled-up status, e.g. "In progress, rolled
 * up from 4 tasks". The ", " separator is explicit because the accname engines
 * disagree about leading whitespace on an inline text node (web rule 328(d)).
 */
export function statusRollupPhrase(status: TaskStatus, count: number): string {
  const label = STATUS_LABEL[status] ?? status;
  return `${label}, rolled up from ${count} ${count === 1 ? 'task' : 'tasks'}`;
}

interface StatusPillProps {
  status: TaskStatus;
  /** `task.statusSource`; `'derived'` / `'none'` swap in the read-only treatment. */
  source?: Task['statusSource'];
  rollupCount?: number;
}

/**
 * Status pill. A rolled-up phase status reads as derived: transparent, 1px
 * dashed, secondary text and the word "rolled up" inside, so the signal
 * survives forced colors. It is a plain span — not focusable, no hover. The
 * accessible name is an sr-only completion in the same element (never an
 * aria-label, which would replace the visible subject).
 */
export function StatusPill({ status, source, rollupCount = 0 }: StatusPillProps) {
  if (source === 'none') {
    return (
      <span className="text-sm text-neutral-text-secondary" data-testid="status-none">
        <span aria-hidden="true">{'\u2014'}</span>
        <span className="sr-only">No status, no tasks in this phase</span>
      </span>
    );
  }
  if (source === 'derived') {
    return (
      <span
        data-testid="status-pill-derived"
        className="inline-flex items-center gap-1 h-5 px-1.5 border border-dashed border-neutral-border rounded text-xs font-medium bg-transparent text-neutral-text-secondary"
      >
        <span aria-hidden="true">{STATUS_LABEL[status] ?? status}</span>
        <span aria-hidden="true" className="tppm-mono text-xs">
          rolled up
        </span>
        <span className="sr-only">{statusRollupPhrase(status, rollupCount)}</span>
      </span>
    );
  }
  return (
    <span
      className={`inline-flex items-center h-5 px-1.5 border rounded text-xs font-medium
        ${STATUS_CLS[status] ?? STATUS_CLS.NOT_STARTED}`}
    >
      {STATUS_LABEL[status] ?? status}
    </span>
  );
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length === 1) return (parts[0]?.[0] ?? '').toUpperCase();
  return ((parts[0]?.[0] ?? '') + (parts.at(-1)?.[0] ?? '')).toUpperCase();
}

/**
 * Initials-only avatar chip. The full name is the accessible name (screen
 * readers already had it); `Tooltip` surfaces the same string to a sighted
 * mouse/keyboard/touch user who only sees two letters (#2389, rule 287).
 * `describe={false}` because the tooltip restates the `aria-label` verbatim —
 * wiring `aria-describedby` too would announce the name twice.
 */
export function OwnerAvatar({ name, kind }: { name: string; kind?: ResourceKind }) {
  const tile = tileKind(kind);
  if (tile) {
    const label = nameWithKind(name, kind);
    return (
      <Tooltip content={label} describe={false}>
        <NonHumanTile kind={tile} label={label} size={22} />
      </Tooltip>
    );
  }
  return (
    <Tooltip content={name} describe={false}>
      <span
        role="img"
        aria-label={name}
        className="w-6 h-6 rounded-full bg-brand-primary/20 text-brand-primary
          flex items-center justify-center text-xs font-semibold"
      >
        {initials(name)}
      </span>
    </Tooltip>
  );
}

/**
 * A read-only CPM float cell for the Flat/Grouped table (#3344).
 *
 * `hidden lg:flex` matches the header's own `hidden lg:block` — the two must
 * carry the same breakpoint or the body drifts a column out of alignment with
 * the heading above it, which no type check can see.
 *
 * Null means CPM has not run for this row and renders an em-dash, never `0d`:
 * "no answer yet" and "no slack at all" are opposite readings, and the second
 * one is the alarming one. Negative float is the one value that changes what a
 * reader does next, so it takes the critical colour AND semibold weight AND
 * keeps its minus sign — colour is never the sole carrier (web rules 12/120).
 */
export function GridFloatCell({
  value,
  label,
}: {
  value: number | null | undefined;
  label: 'Total float' | 'Free float';
}) {
  const late = typeof value === 'number' && value < 0;
  return (
    <span
      role="gridcell"
      aria-label={
        value === null || value === undefined
          ? `${label}: not computed yet`
          : late
            ? `${label}: ${Math.abs(value)} working days late`
            : `${label}: ${value} working ${value === 1 ? 'day' : 'days'}`
      }
      className={[
        'hidden lg:flex items-center justify-end flex-shrink-0 tppm-mono text-xs',
        'lg:w-24 lg:text-right lg:pr-2',
        late ? 'text-semantic-critical font-semibold' : 'text-neutral-text-secondary',
      ].join(' ')}
    >
      {value === null || value === undefined ? '—' : `${value}d`}
    </span>
  );
}

export function fmtDate(iso: string | undefined): string {
  if (!iso) return '—';
  return fmtUtcShort(iso);
}
