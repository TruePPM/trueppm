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
  /** ISO timestamp of the most recent successful cpm_complete event. */
  recalculatedAt: string | null;
  /**
   * The project and client clock (ms) of the last recalculation this session saw
   * succeed (#4831). Compared against that project's query `dataUpdatedAt` — also
   * the client clock, so server/client skew cannot flip it — to let a live success
   * override a `schedule_failed_at` the cached project detail still carries. Keyed
   * by project: a success on project A says nothing about project B, whose cached
   * detail may still be inside its staleTime when the user returns to it.
   */
  cpmSucceededAt: { projectId: string; at: number } | null;
  setRecalculating: (isRecalculating: boolean) => void;
  setCpmError: (error: CpmError) => void;
  setCpmComplete: (recalculatedAt: string) => void;
  /** A scheduling run on `projectId` completed: clears the live error and stamps `cpmSucceededAt`. */
  markCpmSucceeded: (projectId: string) => void;
}

export const useSchedulerStore = create<SchedulerState>()((set) => ({
  isRecalculating: false,
  cpmError: null,
  recalculatedAt: null,
  cpmSucceededAt: null,
  setRecalculating: (isRecalculating) => set({ isRecalculating }),
  setCpmError: (error) => set({ isRecalculating: false, cpmError: error }),
  setCpmComplete: (recalculatedAt) =>
    set({ isRecalculating: false, cpmError: null, recalculatedAt }),
  markCpmSucceeded: (projectId) =>
    set({ cpmError: null, cpmSucceededAt: { projectId, at: Date.now() } }),
}));
