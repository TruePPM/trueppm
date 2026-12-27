import { create } from 'zustand';

export interface CpmError {
  error: 'cyclic_dependency' | 'internal_error';
  cycle: string[];
}

interface SchedulerState {
  /** True while the CPM engine is running (cpm_queued received, cpm_complete not yet received). */
  isRecalculating: boolean;
  /** Set when the server sends cpm_error; cleared on the next cpm_queued. */
  cpmError: CpmError | null;
  /**
   * Counts the recalculations this client has seen complete. Read it only for
   * change: a panel holding a value the engine computed refetches when it moves.
   * A counter, not the project finish: a run that leaves the finish alone can still
   * change the driving chain. One run may count twice, because the server announces
   * it on two events, so debounce (`useAfterRecalculation` does).
   */
  recalcSeq: number;
  setRecalculating: (isRecalculating: boolean) => void;
  setCpmError: (error: CpmError) => void;
  setCpmComplete: () => void;
}

export const useSchedulerStore = create<SchedulerState>()((set) => ({
  isRecalculating: false,
  cpmError: null,
  recalcSeq: 0,
  setRecalculating: (isRecalculating) => set({ isRecalculating }),
  setCpmError: (error) => set({ isRecalculating: false, cpmError: error }),
  setCpmComplete: () =>
    set((s) => ({ isRecalculating: false, cpmError: null, recalcSeq: s.recalcSeq + 1 })),
}));
