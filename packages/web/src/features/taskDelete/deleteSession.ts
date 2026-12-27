import { create } from 'zustand';
import type { DeleteReceipt } from './deleteReceipt';

/** A delete made in this tab that ⌘Z can still take back. */
export interface UndoableDelete {
  projectId: string;
  receipt: DeleteReceipt;
  /** The toast offering this Undo, so any other way of undoing can take it down. */
  toastId?: string;
  onUndone?: (receipt: DeleteReceipt) => void;
}

interface DeleteSessionState {
  /** Newest last. */
  deletes: UndoableDelete[];
  /** The project whose Trash is open, or null. */
  trashProjectId: string | null;
  remember: (entry: UndoableDelete) => void;
  forget: (undoToken: string) => void;
  openTrash: (projectId: string) => void;
  closeTrash: () => void;
}

const CAP = 50;

/**
 * What this tab deleted, so ⌘Z works on views that keep no trail of their own, and
 * which Trash is open, so a toast can open it from any page. Memory only: a reload
 * leaves the deletes in Trash, where they are easier to see than behind a keystroke.
 */
export const useDeleteSession = create<DeleteSessionState>((set) => ({
  deletes: [],
  trashProjectId: null,
  remember: (entry) => set((s) => ({ deletes: [...s.deletes, entry].slice(-CAP) })),
  forget: (undoToken) =>
    set((s) => ({ deletes: s.deletes.filter((d) => d.receipt.undo_token !== undoToken) })),
  openTrash: (trashProjectId) => set({ trashProjectId }),
  closeTrash: () => set({ trashProjectId: null }),
}));

const HANDLE = 'task-delete:';

/** The Schedule trail keeps one string per act; this one names a delete. */
export const deleteTrailHandle = (receipt: DeleteReceipt) => `${HANDLE}${receipt.undo_token}`;

export const isDeleteTrailHandle = (handle: string) => handle.startsWith(HANDLE);

/** The delete a trail handle names, or null once its undo has been tried. */
export function deleteForTrailHandle(handle: string): UndoableDelete | null {
  const token = handle.slice(HANDLE.length);
  return useDeleteSession.getState().deletes.find((d) => d.receipt.undo_token === token) ?? null;
}
