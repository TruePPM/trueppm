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
  target: TimeEditTarget | null;
  open: (target: TimeEditTarget) => void;
  close: () => void;
}

/**
 * The entry being changed from a toast's Edit. By then the form that logged it is gone, and
 * often its page too, so the shell holds the popover (`TimeEditHost`).
 */
export const useTimeEditStore = create<TimeEditState>((set) => ({
  target: null,
  open: (target) => set({ target }),
  close: () => set({ target: null }),
}));
