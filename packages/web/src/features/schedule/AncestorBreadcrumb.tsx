import { useMemo, type RefObject } from 'react';
import type { Task } from '@/types';
import type { GanttEngine } from './engine';
import { useRowViewport } from './useRowViewport';

/** The phases above a row, outermost first. */
export function ancestorTrail(byId: ReadonlyMap<string, Task>, row: Task | undefined): Task[] {
  const trail: Task[] = [];
  const seen = new Set<string>();
  for (let id = row?.parentId; id && !seen.has(id); ) {
    seen.add(id);
    const parent = byId.get(id);
    if (!parent) break;
    trail.unshift(parent);
    id = parent.parentId;
  }
  return trail;
}

const rowsText = (n: number, where: string) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? 'row' : 'rows'} ${where}`;

interface Props {
  /** Listed rows, in order. */
  tasks: readonly Task[];
  engine: GanttEngine | null;
  canvasScrollRef: RefObject<HTMLDivElement | null>;
  onGoTo: (task: Task) => void;
}

/**
 * Where the rows on screen sit in the plan: the phases above the first one, and how many
 * rows are off each end (ADR-1485). Scrolled into the middle of a long phase, the outline
 * shows only its children, with nothing to say whose they are.
 *
 * Shown only while some rows are off screen. It takes its own strip and not a place over
 * the list, so it never covers a row.
 */
export function AncestorBreadcrumb({ tasks, engine, canvasScrollRef, onGoTo }: Props) {
  const view = useRowViewport(canvasScrollRef, engine);
  const byId = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const shown = view.last - view.first + 1;
  if (view.height === 0 || tasks.length <= shown) return null;
  const trail = ancestorTrail(byId, tasks[view.first]);
  const below = Math.max(0, tasks.length - 1 - view.last);
  return (
    <div
      data-testid="schedule-breadcrumb"
      className="flex h-7 shrink-0 items-center gap-3 border-b border-neutral-border bg-neutral-surface px-3 text-xs text-neutral-text-secondary [@media(pointer:coarse)]:h-11"
    >
      <nav aria-label="Phases above the first row shown" className="min-w-0 flex-1">
        <ol className="flex min-w-0 items-center gap-1">
          {trail.map((t, i) => (
            <li key={t.id} className="flex min-w-0 items-center gap-1">
              {i > 0 && <span aria-hidden="true">›</span>}
              <button
                type="button"
                onClick={() => onGoTo(t)}
                className="min-h-6 truncate rounded-control px-1 hover:text-neutral-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-primary [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
              >
                {t.wbs ? `${t.wbs} ${t.name}` : t.name}
              </button>
            </li>
          ))}
        </ol>
      </nav>
      <span className="shrink-0 tabular-nums">
        {rowsText(view.first, 'above')} · {rowsText(below, 'below')}
      </span>
    </div>
  );
}
