import type { Task } from '@/types';

/** One recurring series as the outline draws it, keyed by the row that carries its toggle. */
export interface RecurringGroup {
  templateId: string;
  /** Occurrences in the list, never counting the recurring task itself. */
  count: number;
  isOpen: boolean;
  /**
   * The first occurrence, when it is not the row right below the toggle. Opening the
   * series scrolls there, or the rows would appear somewhere the reader cannot see.
   */
  jumpToId: string | null;
}

export interface RecurringCollapse {
  rows: Task[];
  groupByRowId: Map<string, RecurringGroup>;
  hiddenIds: Set<string>;
}

/**
 * Fold each recurring series into one outline row.
 *
 * Presentation only: it drops rows from an ordered list and never moves or renumbers
 * one, so WBS codes, sibling order and hierarchy are what they were. The series comes
 * from the server's `recurrenceTemplateId`, never from matching names. An occurrence
 * somebody has filed under a phase is planned work with a place of its own and stays put.
 *
 * The recurring task carries the toggle when it is listed; otherwise (it was deleted,
 * filtered out, or sits in a folded phase) the first occurrence does, so a series never
 * leaves the outline without a trace.
 *
 * @param openIds - Template ids the reader has opened.
 * @param mustShow - Rows that may not be hidden (a filter match, a linked row). Their
 *   series is listed in full and carries no toggle, since closing it could not work.
 */
export function collapseRecurring(
  rows: readonly Task[],
  openIds: ReadonlySet<string>,
  mustShow: (id: string) => boolean,
): RecurringCollapse {
  const series = new Map<string, Task[]>();
  for (const row of rows) {
    if (!row.recurrenceTemplateId || row.parentId || row.isSummary) continue;
    const list = series.get(row.recurrenceTemplateId);
    if (list) list.push(row);
    else series.set(row.recurrenceTemplateId, [row]);
  }
  const groupByRowId = new Map<string, RecurringGroup>();
  const hiddenIds = new Set<string>();
  if (series.size === 0) return { rows: [...rows], groupByRowId, hiddenIds };

  const indexById = new Map(rows.map((r, i) => [r.id, i]));
  for (const [templateId, occurrences] of series) {
    const first = occurrences[0];
    const carrierId = indexById.has(templateId) ? templateId : first.id;
    const foldable = occurrences.filter((o) => o.id !== carrierId);
    if (foldable.length === 0 || foldable.some((o) => mustShow(o.id))) continue;
    const isOpen = openIds.has(templateId);
    const isAdjacent = indexById.get(foldable[0].id) === (indexById.get(carrierId) ?? 0) + 1;
    groupByRowId.set(carrierId, {
      templateId,
      count: occurrences.length,
      isOpen,
      jumpToId: isAdjacent ? null : foldable[0].id,
    });
    if (!isOpen) for (const o of foldable) hiddenIds.add(o.id);
  }
  return { rows: rows.filter((r) => !hiddenIds.has(r.id)), groupByRowId, hiddenIds };
}
