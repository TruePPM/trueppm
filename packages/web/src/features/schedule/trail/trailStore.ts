/**
 * Session trail for structural acts on the outline (#2948, epic #2946).
 *
 * Undo on this surface was a keystroke with **nothing to inspect**: a user who
 * indented the wrong row and then made three more edits had no way to see what
 * had happened. That is a lot of trust to ask for from gestures that move and
 * delete whole subtrees. The trail is the record — newest first, capped, and
 * scoped to the session that made it.
 *
 * A store rather than component state for the same reason as `reconcileStore`:
 * the trail must survive a tab switch between Grid and Timeline, which unmounts
 * the outline. It is deliberately **not** persisted — a trail restored from
 * localStorage would assert acts from a session whose context is gone, and the
 * word "this session" would be a lie.
 *
 * Scoped per project so switching projects does not show someone else's plan's
 * history.
 */
import { create } from 'zustand';

/**
 * Entries older than this fall off the end; the trail is a recent-history view.
 *
 * Ten ran out inside one ordinary restructuring pass (#3804). Entries are a few
 * dozen bytes of text in memory and the panel scrolls, so depth is nearly free;
 * the real limit on an undo is the server ledger's window, not this number.
 */
export const TRAIL_CAP = 50;

export interface TrailEntry {
  id: number;
  /** The same sentence the live region announced. */
  text: string;
  /** Wall-clock, for the `14:32` stamp in the popover. */
  at: Date;
  /**
   * Server ledger handle for `POST /structural-operations/{id}/undo/` (ADR-0880).
   *
   * Absent on acts this tree cannot reverse — duplicate, convert-to-milestone and
   * single-row insert have no ledger row. A delete puts its own handle here, one that
   * names its undo token (`deleteTrailHandle`). An entry without one renders as a record with no control, which is the whole point:
   * the trail must never offer an Undo it cannot honour (#2974).
   */
  operationId?: string;
  /** Set once its undo succeeds, so the entry reads as spent rather than vanishing. */
  undone?: boolean;
  /**
   * Whether this act sits ON the undo stack, or merely beside it (#3018).
   *
   * Defaults to `true`, which is the safe reading: an act this tree cannot reverse
   * blocks the ones behind it, because undoing an older act underneath a newer
   * irreversible one leaves the outline in a state the user never produced.
   *
   * `false` is for an act that touches **only rows that did not exist** when the
   * older act ran, so reversing that older act cannot interact with it. A single-row
   * insert is the case this exists for, and it needs to be: insert is the most
   * frequent gesture on the surface, so treating it as a barrier would mean ⌘Z dies
   * the moment a user adds a row — which is exactly when they are most likely to want
   * it. Before insert was recorded at all this was the behavior by omission; the flag
   * keeps it deliberate rather than accidental.
   */
  blocksUndo?: boolean;
}

interface TrailState {
  projectId: string | null;
  entries: TrailEntry[];
  /** Returns the new entry's id so a caller can attach a ledger handle later. */
  record: (projectId: string, text: string, operationId?: string, blocksUndo?: boolean) => number;
  /** Late-bind a ledger handle once the mutation that earned it has responded. */
  attachOperation: (entryId: number, operationId: string | null) => void;
  markUndone: (entryId: number) => void;
  clear: () => void;
}

let seq = 0;

export const useTrailStore = create<TrailState>((set) => ({
  projectId: null,
  entries: [],
  record: (projectId, text, operationId, blocksUndo = true) => {
    // The id is minted here rather than inside `set` so it can be returned: the
    // structural endpoints only reveal their `operation_id` when they respond, which
    // is after the sentence has already been announced and recorded.
    const id = ++seq;
    set((s) => {
      // A project switch resets rather than appends: "3 changes this session"
      // must never count acts performed on a different plan.
      const base = s.projectId === projectId ? s.entries : [];
      const next = [...base, { id, text, at: new Date(), operationId, blocksUndo }];
      return {
        projectId,
        entries: next.length > TRAIL_CAP ? next.slice(next.length - TRAIL_CAP) : next,
      };
    });
    return id;
  },
  attachOperation: (entryId, operationId) =>
    set((s) => ({
      entries: operationId
        ? s.entries.map((e) => (e.id === entryId ? { ...e, operationId } : e))
        : s.entries,
    })),
  markUndone: (entryId) =>
    set((s) => ({
      entries: s.entries.map((e) => (e.id === entryId ? { ...e, undone: true } : e)),
    })),
  clear: () => set({ projectId: null, entries: [] }),
}));

const NO_ENTRIES: TrailEntry[] = [];

/**
 * The entries that belong to `projectId`, and the only way a surface should read them.
 *
 * The store is a singleton that resets only when an act is *recorded* on another
 * project, so after navigating it still holds the previous plan's acts: unscoped, ⌘Z
 * on project B would POST the undo of project A's operation.
 */
export function entriesForProject(
  state: Pick<TrailState, 'projectId' | 'entries'>,
  projectId: string | null | undefined,
): TrailEntry[] {
  return projectId && state.projectId === projectId ? state.entries : NO_ENTRIES;
}

/**
 * The newest act still on the undo stack, reversible or not, or `null`.
 *
 * Spent entries are passed over, and so is an act that sits beside the stack rather
 * than on it (#3018, see `blocksUndo`): the rows it touched did not exist when the
 * older act ran, so reversing that older act cannot interact with it.
 */
export function newestStackEntry(entries: TrailEntry[]): TrailEntry | null {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry.undone && entry.blocksUndo !== false) return entry;
  }
  return null;
}

/**
 * The one entry ⌘Z would reverse right now, or `null`.
 *
 * Rule 316's single derivation: the popover's Undo button and the ⌘Z keybinding both
 * read this, so the control and the keystroke cannot disagree about their target. A
 * hand-maintained second copy of "which one is undoable" would drift in the worst
 * direction — a confident wrong answer gets acted on.
 *
 * Only the newest reversible entry is offered, matching the server, which refuses an
 * out-of-order undo with `not_top_of_stack`. Undoing it makes the next one newest, so
 * repeated ⌘Z walks back through the trail one safe step at a time.
 */
export function newestUndoableEntry(entries: TrailEntry[]): TrailEntry | null {
  // An entry with no ledger handle is an act this tree cannot reverse. It does not just
  // fail to be the target: it blocks the ones behind it, because undoing an older act
  // while a newer unreversible one sits on top would leave the outline in a state the
  // user never produced.
  const entry = newestStackEntry(entries);
  return entry?.operationId ? entry : null;
}
