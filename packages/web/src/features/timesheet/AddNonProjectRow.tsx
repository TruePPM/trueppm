/**
 * "Add non-project time" control for the weekly timesheet (#5243, ADR-1495 §4 amendment).
 *
 * Adds an empty Non-project row — Paid time off, Admin or Training — that records its
 * hours with no task: a cell save on that row POSTs to `/me/time-entries/` with the
 * category, and the time is never costed to a project. A category already shown as a
 * task-less row is not offered again, and when all three are shown the control renders
 * nothing rather than an empty choice.
 *
 * A native `<select>` plus an explicit Add button, not change-on-select: picking an
 * option with the keyboard must not commit a row (WCAG 3.2.2 On Input).
 */
import { useId, useMemo, useState } from 'react';
import { FOCUS_RING } from '@/components/page2/classes';
import type { CellTaskMeta } from '@/hooks/useWeekTimesheet';
import {
  NON_PROJECT_CATEGORIES,
  NON_PROJECT_LABEL,
  nonProjectRowMeta,
  rowKeyOf,
  type NonProjectCategory,
  type TimesheetRow,
} from './weekModel';

interface AddNonProjectRowProps {
  /** The rows already shown, so a category with a task-less row is not offered twice. */
  rows: TimesheetRow[];
  onAdd: (meta: CellTaskMeta) => void;
}

/** The categories that have no task-less row yet, in display order. */
export function availableNonProjectCategories(rows: TimesheetRow[]): NonProjectCategory[] {
  const present = new Set(rows.map(rowKeyOf));
  return NON_PROJECT_CATEGORIES.filter((c) => !present.has(rowKeyOf(nonProjectRowMeta(c))));
}

export function AddNonProjectRow({ rows, onAdd }: AddNonProjectRowProps) {
  const selectId = useId();
  const available = useMemo(() => availableNonProjectCategories(rows), [rows]);
  const [picked, setPicked] = useState<NonProjectCategory | null>(null);
  if (available.length === 0) return null;
  // Fall back to the first offered category when the last pick has since become a row.
  const value = picked !== null && available.includes(picked) ? picked : available[0];

  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-neutral-border px-3 py-2 text-sm">
      <label htmlFor={selectId} className="text-neutral-text-secondary">
        Add non-project time
      </label>
      <select
        id={selectId}
        value={value}
        onChange={(e) => setPicked(e.target.value as NonProjectCategory)}
        className={`min-h-[44px] rounded-lg border border-neutral-border bg-neutral-surface px-2 text-sm text-neutral-text-primary ${FOCUS_RING}`}
      >
        {available.map((c) => (
          <option key={c} value={c}>
            {NON_PROJECT_LABEL[c]}
          </option>
        ))}
      </select>
      <button
        type="button"
        onClick={() => onAdd(nonProjectRowMeta(value))}
        className={`inline-flex min-h-[44px] items-center rounded-lg border border-neutral-border px-3 font-medium text-neutral-text-primary hover:bg-neutral-surface-raised ${FOCUS_RING}`}
      >
        Add row
      </button>
    </div>
  );
}
