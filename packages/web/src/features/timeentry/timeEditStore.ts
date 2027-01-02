import { create } from 'zustand';

/** The task a form logs to. */
export interface LogTimeTask {
  id: string;
  name: string;
  /** The citable reference, such as `PLAT-T-10`. */
  ref?: string | null;
  projectId?: string | null;
  projectName?: string | null;
}

/** A saved entry, as the form needs it to change it. */
export interface EditableEntry {
  id: string;
  minutes: number;
  /** `YYYY-MM-DD`. */
  date: string;
  note: string;
  /** The `server_version` shown; null while the entry still waits on this device. */
  baseVersion: number | null;
}

interface TimeEditTarget {
  task: LogTimeTask;
  entry: EditableEntry;
}

interface TimeEditState {
  /** The entry being changed, or null. */
  target: TimeEditTarget | null;
  /** A new entry asked for from somewhere with nothing to hang the form on, such as Cmd+K. */
  adding: { initialTask?: LogTimeTask } | null;
  open: (target: TimeEditTarget) => void;
  openNew: (initialTask?: LogTimeTask) => void;
  close: () => void;
}

/**
 * The popover the shell itself holds (`TimeEditHost`), for a request whose surface is gone
 * by the time the form shows: a toast's Edit, whose form and often page have closed, and
 * the command palette and account menu, which close as they ask.
 */
export const useTimeEditStore = create<TimeEditState>((set) => ({
  target: null,
  adding: null,
  open: (target) => set({ target, adding: null }),
  openNew: (initialTask) => set({ adding: { initialTask }, target: null }),
  close: () => set({ target: null, adding: null }),
}));
