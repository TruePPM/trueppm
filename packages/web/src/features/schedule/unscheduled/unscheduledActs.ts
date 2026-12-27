import { create } from 'zustand';

/** One bulk act from the Unscheduled trays that can still be undone. */
interface UndoableAct {
  handle: string;
  undo: () => void;
  /** Its undo request is out, so a second Undo must not send it again. */
  running?: boolean;
}

interface ActsState {
  acts: UndoableAct[];
  remember: (undo: () => void) => string;
  take: (handle: string) => (() => void) | null;
  /** The request answered: forget a reversed act, offer a failed one again. */
  settle: (handle: string, reversed: boolean) => void;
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
  // Claimed, not just read: the toast's Undo and ⌘Z must not both send it.
  take: (handle) => {
    const act = get().acts.find((a) => a.handle === handle);
    if (!act || act.running) return null;
    set((s) => ({
      acts: s.acts.map((a) => (a.handle === handle ? { ...a, running: true } : a)),
    }));
    return act.undo;
  },
  settle: (handle, reversed) =>
    set((s) => ({
      acts: reversed
        ? s.acts.filter((a) => a.handle !== handle)
        : s.acts.map((a) => (a.handle === handle ? { ...a, running: false } : a)),
    })),
}));

/** Undo from the trail or ⌘Z. Returns a sentence when there is nothing left to send. */
export function undoUnscheduledAct(handle: string): string | null {
  const { acts, take } = useUnscheduledActs.getState();
  if (!acts.some((a) => a.handle === handle)) return 'That change can’t be undone from here.';
  take(handle)?.();
  return null;
}

export const isUnscheduledActHandle = (handle: string) => handle.startsWith(HANDLE);
