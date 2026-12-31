import { create } from 'zustand';
import type { RecurringGroup } from './recurringRows';

/**
 * Which recurring series the reader has opened, and the toggle each carrier row draws.
 * A store, not a prop, for the reason `scheduleV2OpeningStore` is one: the row sits four
 * components below the one that derives the visible set.
 */
interface RecurringRowsState {
  openIds: ReadonlySet<string>;
  groupByRowId: ReadonlyMap<string, RecurringGroup>;
  toggle: (templateId: string) => void;
  /** Open these series. No-op, and no re-render, when all are open already. */
  open: (templateIds: readonly string[]) => void;
  /** Fold every series. Unlike `reset`, keeps the toggles the rows are drawing. */
  closeAll: () => void;
  setGroups: (next: ReadonlyMap<string, RecurringGroup>) => void;
  reset: () => void;
}

const sameGroup = (a: RecurringGroup | undefined, b: RecurringGroup) =>
  a?.templateId === b.templateId &&
  a.count === b.count &&
  a.isOpen === b.isOpen &&
  a.jumpToId === b.jumpToId;

export const useRecurringRowsStore = create<RecurringRowsState>((set) => ({
  openIds: new Set<string>(),
  groupByRowId: new Map<string, RecurringGroup>(),
  toggle: (templateId) =>
    set((s) => {
      const next = new Set(s.openIds);
      if (!next.delete(templateId)) next.add(templateId);
      return { openIds: next };
    }),
  open: (templateIds) =>
    set((s) =>
      templateIds.every((id) => s.openIds.has(id))
        ? s
        : { openIds: new Set([...s.openIds, ...templateIds]) },
    ),
  closeAll: () => set({ openIds: new Set<string>() }),
  setGroups: (next) =>
    set((s) =>
      s.groupByRowId.size === next.size &&
      [...next].every(([id, g]) => sameGroup(s.groupByRowId.get(id), g))
        ? s
        : { groupByRowId: next },
    ),
  reset: () => set({ openIds: new Set<string>(), groupByRowId: new Map() }),
}));
