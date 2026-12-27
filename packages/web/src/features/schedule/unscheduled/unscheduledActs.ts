import { create } from 'zustand';

/** One bulk act from the Unscheduled trays that can still be undone. */
interface UndoableAct {
  handle: string;
  undo: () => void;
}

interface ActsState {
  acts: UndoableAct[];
  remember: (undo: () => void) => string;
  take: (handle: string) => (() => void) | null;
}

const HANDLE = 'unscheduled-act:';
const CAP = 50;
let seq = 0;

/** The session trail keeps one string per act; these name the acts it can reverse. */
export const useUnscheduledActs = create<ActsState>((set, get) => ({
  acts: [],
  remember: (undo) => {
    const handle = `${HANDLE}${++seq}`;
    set((s) => ({ acts: [...s.acts, { handle, undo }].slice(-CAP) }));
    return handle;
  },
  // Taken, not read: the toast's Undo and ⌘Z must not both send it.
  take: (handle) => {
    const act = get().acts.find((a) => a.handle === handle);
    if (!act) return null;
    set((s) => ({ acts: s.acts.filter((a) => a.handle !== handle) }));
    return act.undo;
  },
}));

export const isUnscheduledActHandle = (handle: string) => handle.startsWith(HANDLE);
